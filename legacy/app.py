"""Single-agency SMS pilot. No imported phone numbers can enter the send queue."""
import os, sqlite3, secrets, json, re, hashlib, time, urllib.parse, urllib.request, urllib.error, base64
from contextlib import contextmanager
from datetime import datetime, timezone
from fastapi import FastAPI, Request, Depends, HTTPException
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel

app=FastAPI(title='TextTorta pilot'); basic=HTTPBasic()
def now(): return datetime.now(timezone.utc).isoformat()
def env(k): return os.getenv(k,'')
def ready():
    return env('LIVE_SEND')=='YES' and all(env(k) for k in ('TWILIO_ACCOUNT_SID','TWILIO_AUTH_TOKEN','TWILIO_MESSAGING_SERVICE_SID','SENDER_NUMBER','PUBLIC_BASE_URL','APPROVED_CAMPAIGN_REF','OPT_IN_DISCLOSURE','APPROVED_MESSAGE','BRAND_NAME','ADMIN_PASSWORD'))
@contextmanager
def db():
    c=sqlite3.connect(env('DB_PATH') or 'texttorta.sqlite3', timeout=15); c.row_factory=sqlite3.Row
    c.execute('PRAGMA foreign_keys=ON')
    try:
        yield c; c.commit()
    except: c.rollback(); raise
    finally: c.close()
def init():
    with db() as c:
        c.executescript('''PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS contacts(phone TEXT PRIMARY KEY, joined_at TEXT, disclosure TEXT, suppressed INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbound(sid TEXT PRIMARY KEY, phone TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, body TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id), phone TEXT NOT NULL REFERENCES contacts(phone), status TEXT NOT NULL, provider_sid TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(campaign_id,phone));
        CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status,created_at);
        CREATE INDEX IF NOT EXISTS inbound_phone ON inbound(phone,received_at DESC);
        CREATE INDEX IF NOT EXISTS contacts_eligible ON contacts(suppressed,joined_at);
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, job_id TEXT, status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS market_research(id INTEGER PRIMARY KEY, category TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, radius INTEGER NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS screening(phone TEXT PRIMARY KEY REFERENCES contacts(phone), line_type TEXT NOT NULL, dnc TEXT NOT NULL, checked_at TEXT NOT NULL);''')
@app.on_event('startup')
def startup(): init()
def admin(creds:HTTPBasicCredentials=Depends(basic)):
    pw=env('ADMIN_PASSWORD')
    if not pw or len(pw)<16 or not secrets.compare_digest(creds.username.encode(), b'admin') or not secrets.compare_digest(creds.password.encode(),pw.encode()):
        raise HTTPException(401,'Authentication required',headers={'WWW-Authenticate':'Basic'})
def write_auth(req:Request, _:None=Depends(admin)):
    if req.headers.get('X-TextTorta-Action')!='confirmed': raise HTTPException(403,'Missing action header')
def valid_phone(p): return bool(re.fullmatch(r'\+1[2-9][0-9]{9}',p or ''))
def audit(c,action,detail): c.execute('INSERT INTO audit(action,detail,created_at) VALUES(?,?,?)',(action,detail,now()))
def inbound_event(sid,phone,body,optout=''):
    if not sid or not valid_phone(phone): raise ValueError('Invalid inbound record')
    with db() as c:
        c.execute('BEGIN IMMEDIATE')
        if c.execute('SELECT 1 FROM inbound WHERE sid=?',(sid,)).fetchone(): return
        c.execute('INSERT INTO inbound VALUES(?,?,?,?)',(sid,phone,body,now()))
        c.execute('INSERT OR IGNORE INTO contacts(phone,updated_at) VALUES(?,?)',(phone,now()))
        # Conservatively suppress all opt-out language; START alone never grants marketing consent.
        stop=optout.upper()=='STOP' or bool(re.search(r'\b(stop|stopall|unsubscribe|cancel|end|quit|revoke|remove|opt\s*out|do not|don.t|no more)\b',body,re.I))
        if stop:
            c.execute('UPDATE contacts SET suppressed=1,joined_at=NULL,disclosure=NULL,updated_at=? WHERE phone=?',(now(),phone))
            c.execute("UPDATE jobs SET status='blocked',updated_at=? WHERE phone=? AND status='queued'",(now(),phone)); audit(c,'opt_out',sid)
        elif body.strip().upper()=='JOIN' and env('OPT_IN_DISCLOSURE') and env('APPROVED_CAMPAIGN_REF'):
            evidence=json.dumps({'inbound_sid':sid,'campaign':env('APPROVED_CAMPAIGN_REF'),'sender':env('SENDER_NUMBER'),'disclosure':env('OPT_IN_DISCLOSURE')})
            c.execute('UPDATE contacts SET suppressed=0,joined_at=?,disclosure=?,updated_at=? WHERE phone=?',(now(),evidence,now(),phone)); audit(c,'opt_in',sid)
        else:
            # Any uncertain reply is held for review, rather than ignoring possible revocation.
            c.execute('UPDATE contacts SET suppressed=1,joined_at=NULL,disclosure=NULL,updated_at=? WHERE phone=?',(now(),phone)); c.execute("UPDATE jobs SET status='blocked',updated_at=? WHERE phone=? AND status='queued'",(now(),phone)); audit(c,'reply_hold',sid)
def screened(c, phone):
    from datetime import timedelta
    r=c.execute('SELECT * FROM screening WHERE phone=?',(phone,)).fetchone()
    if not r or r['line_type']!='mobile' or r['dnc']!='not_listed': return False
    try:
        age=datetime.now(timezone.utc)-datetime.fromisoformat(r['checked_at'])
        if not timedelta(0)<=age<=timedelta(hours=24): return False
    except ValueError: return False
    from verification import dnc_status
    return dnc_status(phone)=='not_listed'
def test_recipient(phone):
    return phone in {p.strip() for p in env('PILOT_TEST_RECIPIENTS').split(',') if p.strip()}
def eligible(row):
    if not row or row['suppressed'] or not row['joined_at']: return False
    try:
        e=json.loads(row['disclosure']); return e['campaign']==env('APPROVED_CAMPAIGN_REF') and e['sender']==env('SENDER_NUMBER') and e['disclosure']==env('OPT_IN_DISCLOSURE')
    except (ValueError,KeyError,TypeError): return False
class Launch(BaseModel): confirmation:str
@app.post('/api/campaigns',dependencies=[Depends(write_auth)])
def launch(payload:Launch):
    if not ready(): raise HTTPException(409,'Live sending is disabled or onboarding incomplete')
    if payload.confirmation!='SEND TO OPTED-IN CONTACTS': raise HTTPException(400,'Confirmation required')
    body=env('APPROVED_MESSAGE'); brand=env('BRAND_NAME')
    if brand.lower() not in body.lower() or 'stop' not in body.lower(): raise HTTPException(409,'Approved template must identify brand and opt-out')
    cid=secrets.token_hex(16)
    with db() as c:
        c.execute('BEGIN IMMEDIATE')
        if c.execute('SELECT 1 FROM campaigns WHERE body=?',(body,)).fetchone(): raise HTTPException(409,'This approved pilot template has already been queued')
        rows=[r for r in c.execute('SELECT * FROM contacts WHERE suppressed=0 AND joined_at IS NOT NULL') if eligible(r) and test_recipient(r['phone']) and screened(c,r['phone'])]
        if not rows: raise HTTPException(409,'No eligible first-party opt-ins')
        c.execute('INSERT INTO campaigns VALUES(?,?,?)',(cid,body,now()))
        c.executemany('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)',[(secrets.token_hex(16),cid,r['phone'],'queued',None,now(),now()) for r in rows]); audit(c,'launch',cid)
    return {'campaign_id':cid,'queued':len(rows)}
async def signed_form(req):
    if not env('TWILIO_AUTH_TOKEN') or not env('PUBLIC_BASE_URL'): raise HTTPException(503,'Webhook not configured')
    from twilio.request_validator import RequestValidator
    form=await req.form(); url=env('PUBLIC_BASE_URL').rstrip('/')+req.url.path
    if req.url.query: url+='?'+req.url.query
    if not RequestValidator(env('TWILIO_AUTH_TOKEN')).validate(url,form,req.headers.get('X-Twilio-Signature','')): raise HTTPException(403,'Invalid signature')
    if form.get('AccountSid')!=env('TWILIO_ACCOUNT_SID'): raise HTTPException(403,'Account mismatch')
    return form
@app.post('/webhooks/inbound')
async def incoming(req:Request):
    f=await signed_form(req)
    if f.get('To')!=env('SENDER_NUMBER'): raise HTTPException(403,'Sender mismatch')
    try: inbound_event(f.get('MessageSid'),f.get('From'),f.get('Body',''),f.get('OptOutType',''))
    except ValueError: raise HTTPException(400,'Invalid message')
    return Response('<Response/>',media_type='application/xml')
@app.post('/webhooks/status/{job_id}')
async def status(job_id:str,req:Request):
    f=await signed_form(req); s=f.get('MessageStatus',''); s='provider_queued' if s=='queued' else s; sid=f.get('MessageSid','')
    with db() as c:
        r=c.execute('SELECT * FROM jobs WHERE id=?',(job_id,)).fetchone()
        if not r or not sid or (r['provider_sid'] and r['provider_sid']!=sid): raise HTTPException(409,'Message mismatch')
        if f.get('To')!=r['phone'] or f.get('From')!=env('SENDER_NUMBER'): raise HTTPException(403,'Address mismatch')
        c.execute('INSERT INTO events(job_id,status,detail,created_at) VALUES(?,?,?,?)',(job_id,s,f.get('ErrorCode'),now()))
        rank={'submitting':0,'uncertain':0,'accepted':1,'provider_queued':1,'sending':2,'sent':3,'delivered':4,'failed':4,'undelivered':4}
        if s in rank and r['status'] in rank and rank[s]>=rank[r['status']] and rank[r['status']]<4:
            c.execute('UPDATE jobs SET status=?,provider_sid=?,updated_at=? WHERE id=?',(s,sid,now(),job_id))
    return Response(status_code=204)
def dispatch_one(send=None):
    if not ready(): return False
    with db() as c:
        c.execute('BEGIN IMMEDIATE')
        r=c.execute("SELECT j.*,c.body FROM jobs j JOIN campaigns c ON c.id=j.campaign_id WHERE j.status='queued' ORDER BY j.created_at,j.id LIMIT 1").fetchone()
        if not r: return False
        if r['body']!=env('APPROVED_MESSAGE') or not test_recipient(r['phone']) or not screened(c,r['phone']) or not eligible(c.execute('SELECT * FROM contacts WHERE phone=?',(r['phone'],)).fetchone()):
            c.execute("UPDATE jobs SET status='blocked',updated_at=? WHERE id=?",(now(),r['id'])); return True
        c.execute("UPDATE jobs SET status='submitting',updated_at=? WHERE id=?",(now(),r['id']))
    # At-most-once policy: never blindly retry an ambiguous provider response.
    try:
        if not ready(): raise RuntimeError('Live sending disabled')
        with db() as c:
            if r['body']!=env('APPROVED_MESSAGE') or not test_recipient(r['phone']) or not screened(c,r['phone']) or not eligible(c.execute('SELECT * FROM contacts WHERE phone=?',(r['phone'],)).fetchone()):
                c.execute("UPDATE jobs SET status='blocked',updated_at=? WHERE id=? AND status='submitting'",(now(),r['id'])); return True
        sid=(send or send_twilio)(r)
        with db() as c: c.execute("UPDATE jobs SET status='accepted',provider_sid=?,updated_at=? WHERE id=? AND status='submitting'",(sid,now(),r['id']))
    except Exception:
        with db() as c: c.execute("UPDATE jobs SET status='uncertain',updated_at=? WHERE id=? AND status='submitting'",(now(),r['id']))
    return True
def send_twilio(r):
    from twilio.rest import Client
    client=Client(env('TWILIO_ACCOUNT_SID'),env('TWILIO_AUTH_TOKEN'))
    msg=client.messages.create(to=r['phone'],from_=env('SENDER_NUMBER'),messaging_service_sid=env('TWILIO_MESSAGING_SERVICE_SID'),body=r['body'],status_callback=env('PUBLIC_BASE_URL').rstrip('/')+'/webhooks/status/'+r['id'])
    return msg.sid
@app.get('/api/state',dependencies=[Depends(admin)])
def state():
    with db() as c:
        counts={r['status']:r['n'] for r in c.execute('SELECT status,count(*) n FROM jobs GROUP BY status')}
        return {'live_configured':ready(),'sender':env('SENDER_NUMBER') or 'Not provisioned','campaign':env('APPROVED_CAMPAIGN_REF') or 'Not configured','eligible':sum(eligible(r) and test_recipient(r['phone']) and screened(c,r['phone']) for r in c.execute('SELECT * FROM contacts WHERE suppressed=0')),'jobs':counts,'approved_message':env('APPROVED_MESSAGE'),'inbox':[dict(r) for r in c.execute('SELECT * FROM inbound ORDER BY received_at DESC LIMIT 100')]}
@app.get('/',response_class=HTMLResponse,dependencies=[Depends(admin)])
def home():
    from pathlib import Path
    return Path(__file__).with_name('index.html').read_text()

class MarketQuery(BaseModel):
    category:str
    lat:float
    lon:float
    radius:int=2000
@app.post('/api/research',dependencies=[Depends(write_auth)])
def research_market(q:MarketQuery):
    from research import count_market
    try: total=count_market(q.category,q.lat,q.lon,q.radius)
    except Exception: raise HTTPException(502,'Research lookup failed; verify inputs and retry later')
    with db() as c: c.execute('INSERT INTO market_research(category,lat,lon,radius,total,created_at) VALUES(?,?,?,?,?,?)',(q.category,q.lat,q.lon,q.radius,total,now()))
    return {'total':total,'source':'OpenStreetMap / Overpass','note':'Approximate mapped business listings; not unique owners or leads.'}
@app.get('/api/research',dependencies=[Depends(admin)])
def research_history():
    with db() as c: return [dict(r) for r in c.execute('SELECT * FROM market_research ORDER BY id DESC LIMIT 20')]
class ScreenRequest(BaseModel):
    phone:str
@app.post('/api/screen',dependencies=[Depends(write_auth)])
def screen_contact(q:ScreenRequest):
    from verification import line_type,dnc_status
    with db() as c:
        r=c.execute('SELECT * FROM contacts WHERE phone=?',(q.phone,)).fetchone()
        if not eligible(r) or not test_recipient(q.phone): raise HTTPException(409,'Only consenting, allowlisted pilot test recipients can be screened')
    line=line_type(q.phone); dnc=dnc_status(q.phone)
    with db() as c:
        c.execute('INSERT INTO screening VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET line_type=excluded.line_type,dnc=excluded.dnc,checked_at=excluded.checked_at',(q.phone,line,dnc,now()))
    return {'line_type':line,'federal_dnc':dnc,'passed':line=='mobile' and dnc=='not_listed'}
@app.get('/api/contacts',dependencies=[Depends(admin)])
def contact_index(q:str=''):
    if len(q)>12 or (q and not re.fullmatch(r'[+0-9]+',q)): raise HTTPException(400,'Use a phone prefix')
    with db() as c:
        rows=c.execute('SELECT c.phone,c.joined_at,c.suppressed,s.line_type,s.dnc,s.checked_at FROM contacts c LEFT JOIN screening s ON c.phone=s.phone WHERE c.phone>=? AND c.phone<? ORDER BY c.phone LIMIT 100',(q,q+'\uffff'))
        return [dict(r) for r in rows]
