import os,tempfile,json,unittest
from datetime import datetime,timezone,timedelta
from pathlib import Path
from unittest.mock import patch
from fastapi import HTTPException
import app,verification,research
class Unified(unittest.TestCase):
    def test_directory_count_only(self):
        q=research.query_for('Plumbers',26.3,-80.1,2000)
        self.assertIn('out count;',q);self.assertNotIn('out tags',q)
    def test_unknown_category(self):
        with self.assertRaises(ValueError):research.query_for('random',26,-80,2000)
    def test_dnc_snapshot_checks(self):
        with tempfile.TemporaryDirectory() as t,patch.dict(os.environ,{'DNC_DIRECTORY':t}):
            p=Path(t);meta={'downloaded_at':datetime.now(timezone.utc).isoformat(),'full_snapshot':True,'area_code':'206','record_count':1}
            (p/'206.json').write_text(json.dumps(meta));(p/'206.txt').write_text('2065550101\n')
            self.assertEqual(verification.dnc_status('+12065550101'),'listed');self.assertEqual(verification.dnc_status('+12065550102'),'not_listed');self.assertEqual(verification.dnc_status('+14255550102'),'unknown')
            meta['downloaded_at']=(datetime.now(timezone.utc)-timedelta(days=32)).isoformat();(p/'206.json').write_text(json.dumps(meta));self.assertEqual(verification.dnc_status('+12065550102'),'unknown')
            meta['downloaded_at']=datetime.now(timezone.utc).isoformat();meta['record_count']=2;(p/'206.json').write_text(json.dumps(meta));self.assertEqual(verification.dnc_status('+12065550102'),'unknown')
    def test_no_unknown_screen(self):
        with tempfile.TemporaryDirectory() as t,patch.dict(os.environ,{'DB_PATH':t+'/test.db'},clear=True):
            app.init()
            with self.assertRaises(HTTPException):app.screen_contact(app.ScreenRequest(phone='+12065550101'))
    def test_no_credentials_lookup(self):
        with patch.dict(os.environ,{},clear=True):self.assertEqual(verification.line_type('+12065550101'),'unknown')
    def test_contact_index(self):
        with tempfile.TemporaryDirectory() as t,patch.dict(os.environ,{'DB_PATH':t+'/test.db'},clear=True):
            app.init();app.inbound_event('one','+12065550101','hello');app.inbound_event('two','+14255550101','hello')
            self.assertEqual(len(app.contact_index('+1206')),1);self.assertEqual(len(app.contact_index('')),2)
    def test_allowlist_is_required(self):
        with patch.dict(os.environ,{},clear=True):self.assertFalse(app.test_recipient('+12065550101'))
if __name__=='__main__':unittest.main()
