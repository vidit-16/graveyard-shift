import process from 'node:process';

// Drain stdin without parsing it. Even a malformed request must be denied.
process.stdin.resume();
process.stdin.on('end', () => {
  process.stderr.write('Denied: everything you need is in this folder. Use relative paths and do not search outside it.\n');
  process.exitCode = 2;
});
