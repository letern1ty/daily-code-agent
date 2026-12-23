import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from file_governance_capacity import refresh_capacity


class FileCapacityTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        mock_home = patch.object(Path, 'home', return_value=self.home)
        mock_home.start()
        self.addCleanup(mock_home.stop)
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE coverage (id TEXT PRIMARY KEY, entry TEXT NOT NULL)')

    def entry(self, path):
        key = 'directory:' + str(path)
        return json.loads(self.db.execute('SELECT entry FROM coverage WHERE id=?', (key,)).fetchone()[0])

    def test_links_and_private_directories(self):
        project = self.home / 'project'
        project.mkdir()
        asset = project / 'asset'
        asset.write_bytes(b'example')
        os.link(asset, project / 'alias')
        (project / 'cycle').symlink_to(self.home)
        keys = self.home / '.ssh'
        keys.mkdir()
        (keys / 'example').write_bytes(b'fixture')
        refresh_capacity(self.db)
        self.assertEqual(self.entry(project)['files'], 1)
        self.assertEqual(self.entry(keys)['status'], 'excluded')
        self.assertIsNone(self.entry(keys)['files'])

    def test_growth_and_disappearance(self):
        project = self.home / 'project'
        project.mkdir()
        refresh_capacity(self.db)
        before = self.entry(project)
        before['scannedAt'] = '2000-01-01T00:00:00+00:00'
        self.db.execute('UPDATE coverage SET entry=? WHERE id=?', (json.dumps(before), before['id']))
        (project / 'new').write_bytes(os.urandom(16384))
        refresh_capacity(self.db)
        current = self.entry(project)
        self.assertGreater(current['deltaBytes'], 0)
        self.assertEqual(current['deltaBytes'], current['allocatedBytes'] - before['allocatedBytes'])
        self.assertEqual(current['previousScannedAt'], before['scannedAt'])
        project.rename(self.home / 'renamed')
        refresh_capacity(self.db)
        self.assertEqual(self.entry(project)['status'], 'offline')
        self.assertEqual(self.entry(project)['scannedAt'], current['scannedAt'])
