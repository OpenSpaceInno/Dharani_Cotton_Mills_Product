import test from 'node:test';
import assert from 'node:assert/strict';
import ftpAnprWatcher from '../ftp-anpr-watcher.js';

test('parseFileName extracts plate & timestamp from unnamed_vehicleno formats', () => {
  const f1 = ftpAnprWatcher.parseFileName('unnamed_TN15MF2815_20261201131500.jpg');
  assert.ok(f1);
  assert.equal(f1.plate, 'TN15MF2815');
  assert.equal(f1.timestamp, '2026-12-01 13:15:00');

  const f2 = ftpAnprWatcher.parseFileName('unnamed_TN-15-MF-2815_2026-12-01_13-15-00.jpg');
  assert.ok(f2);
  assert.equal(f2.plate, 'TN15MF2815');
  assert.equal(f2.timestamp, '2026-12-01 13:15:00');

  const f3 = ftpAnprWatcher.parseFileName('unnamed_KA01AB9999(CH1_2026_12_01_141530).jpg');
  assert.ok(f3);
  assert.equal(f3.plate, 'KA01AB9999');
  assert.equal(f3.timestamp, '2026-12-01 14:15:30');

  const f4 = ftpAnprWatcher.parseFileName('unnamed_AP39Z1234_1796112345678.jpg');
  assert.ok(f4);
  assert.equal(f4.plate, 'AP39Z1234');
  assert.ok(f4.timestamp.length >= 19);

  const f5 = ftpAnprWatcher.parseFileName('Unkown_TN15MF2815(CH1_2026_11_19_141444).jpg');
  assert.ok(f5);
  assert.equal(f5.plate, 'TN15MF2815');
  assert.equal(f5.timestamp, '2026-11-19 14:14:44');
});

test('parseFileName ignores blacklisted placeholder filenames', () => {
  assert.equal(ftpAnprWatcher.parseFileName('unnamed_CAMERA_20261201131500.jpg'), null);
  assert.equal(ftpAnprWatcher.parseFileName('unnamed_UNKNOWN_20261201131500.jpg'), null);
  assert.equal(ftpAnprWatcher.parseFileName('notes.txt'), null);
});

test('isLocalDirectoryConfig distinguishes local folders from remote FTP servers', () => {
  assert.equal(
    ftpAnprWatcher.isLocalDirectoryConfig({ host: 'local', remoteDir: 'C:\\FTP\\Gate1' }),
    true
  );
  assert.equal(
    ftpAnprWatcher.isLocalDirectoryConfig({ host: 'localhost', remoteDir: 'D:\\FTP_Anpr' }),
    true
  );
  assert.equal(
    ftpAnprWatcher.isLocalDirectoryConfig({ host: '192.168.10.50', remoteDir: '/Dharani' }),
    false
  );
});
