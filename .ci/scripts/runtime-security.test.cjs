const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const dockerfile = fs.readFileSync(path.join(__dirname, '../../Dockerfile'), 'utf8');
const runtimePackages = dockerfile.split('AS runtime-packages\n')[1].split('\nFROM ')[0];

test('the published image uses the runtime-packages stage scanned by CI', () => {
  assert.match(dockerfile, /^FROM runtime-packages AS runtime$/m);
});

test('runtime explicitly upgrades inherited packages alongside runtime dependencies', () => {
  assert.match(runtimePackages, /apt-get update \\\n\s*&& apt-get install -y --no-install-recommends ffmpeg tini zlib1g/);
  assert.match(runtimePackages, /&& apt-get upgrade -y --no-install-recommends/);
});

test('runtime rejects packages older than Debian security fixes without pinning future updates', () => {
  assert.match(runtimePackages, /dpkg --compare-versions "\$\(dpkg-query -W -f='\$\{Version\}' ffmpeg\)" ge '7:7\.1\.6-0\+deb13u1'/);
  assert.match(runtimePackages, /dpkg --compare-versions "\$\(dpkg-query -W -f='\$\{Version\}' zlib1g\)" ge '1:1\.3\.dfsg\+really1\.3\.1-1\+deb13u1'/);
  assert.match(runtimePackages, /dpkg --compare-versions "\$\(dpkg-query -W -f='\$\{Version\}' libkrb5-3\)" ge '1\.21\.3-5\+deb13u2'/);
  assert.doesNotMatch(runtimePackages, /apt-get install[^\n]*zlib1g=/);
  assert.doesNotMatch(runtimePackages, /apt-get install[^\n]*libkrb5-3=/);
});
