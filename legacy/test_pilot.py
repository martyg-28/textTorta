import os, tempfile, unittest
from unittest.mock import patch
from fastapi import HTTPException
import app
class Pilot(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.config=patch.dict(os.environ,{'DB_PATH':self.tmp.name+'/test.db','LIVE_SEND':'YES','TWILIO_ACCOUNT_SID':'test','TWILIO_AUTH_TOKEN':'test','TWILIO_MESSAGING_SERVICE_SID':'test','SENDER_NUMBER':'+12065550100','PUBLIC_BASE_URL':'https://example.invalid','APPROVED_CAMPAIGN_REF':'test-only','OPT_IN_DISCLOSURE':'test agency campaign opt-in disclosure','APPROVED_MESSAGE':'Example Agency: requested updates. Reply STOP to opt out.','BRAND_NAME':'Example Agency','ADMIN_PASSWORD':'test-password-only'},clear=True); self.config.start(); app.init(); self.screen=patch('app.screened',return_value=True); self.screen.start(); self.allowed=patch('app.test_recipient',return_value=True); self.allowed.start()
    def tearDown(self): self.allowed.stop(); self.screen.stop(); self.config.stop(); self.tmp.cleanup()
    def queue(self): return app.launch(app.Launch(confirmation='SEND TO OPTED-IN CONTACTS'))
    def statuses(self):
        with app.db() as c: return [r['status'] for r in c.execute('SELECT status FROM jobs')]
    def test_live_locked(self):
        os.environ['LIVE_SEND']='NO'
        with self.assertRaises(HTTPException): self.queue()
    def test_unknown_and_start_not_eligible(self):
        app.inbound_event('one','+12065550101','START')
        with self.assertRaises(HTTPException): self.queue()
    def test_opt_in_then_stop(self):
        app.inbound_event('one','+12065550101','JOIN'); self.assertEqual(self.queue()['queued'],1)
        app.inbound_event('two','+12065550101','STOP'); self.assertEqual(self.statuses(),['blocked']); self.assertFalse(app.dispatch_one(lambda r:self.fail('must not send')))
    def test_send_once_and_duplicate_campaign(self):
        app.inbound_event('one','+12065550101','JOIN'); app.inbound_event('one','+12065550101','JOIN'); self.queue()
        self.assertTrue(app.dispatch_one(lambda r:'fake-sid')); self.assertFalse(app.dispatch_one(lambda r:self.fail('must not resend'))); self.assertEqual(self.statuses(),['accepted'])
        with self.assertRaises(HTTPException): self.queue()
    def test_timeout_no_retry(self):
        app.inbound_event('one','+12065550101','JOIN'); self.queue()
        def timeout(r): raise TimeoutError()
        app.dispatch_one(timeout); self.assertEqual(self.statuses(),['uncertain']); self.assertFalse(app.dispatch_one(lambda r:self.fail('must not retry')))
    def test_campaign_change_blocks_existing_consent(self):
        app.inbound_event('one','+12065550101','JOIN'); self.queue(); os.environ['APPROVED_CAMPAIGN_REF']='other'; app.dispatch_one(lambda r:self.fail('scope changed')); self.assertEqual(self.statuses(),['blocked'])
    def test_uncertain_reply_holds(self):
        app.inbound_event('one','+12065550101','JOIN'); self.queue(); app.inbound_event('two','+12065550101','Please leave me alone'); self.assertEqual(self.statuses(),['blocked'])
if __name__=='__main__': unittest.main()
