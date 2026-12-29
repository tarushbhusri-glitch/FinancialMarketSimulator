#!/usr/bin/env node
/* Print an argon2id hash for the admin passcode, to paste into the host's
   ADMIN_PASS_HASH environment variable.
     node scripts/hash-password.js            (prompts, input hidden)
     echo -n 'my passcode' | node scripts/hash-password.js
   The passcode itself is never written anywhere. */
const { hashPassword, ARGON2_AVAILABLE } = require('../security.js');

if(!ARGON2_AVAILABLE){
  console.error('The argon2 package is not installed. Run `npm install` in this folder first.');
  process.exit(1);
}

function readHidden(prompt){
  return new Promise((resolve)=>{
    const stdin = process.stdin;
    if(!stdin.isTTY){
      let data=''; stdin.setEncoding('utf8');
      stdin.on('data', c=>data+=c); stdin.on('end', ()=>resolve(data.replace(/\r?\n$/,'')));
      return;
    }
    process.stderr.write(prompt);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let s='';
    stdin.on('data', function onData(ch){
      if(ch==='\r' || ch==='\n' || ch==='\u0004'){
        stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
        process.stderr.write('\n'); resolve(s);
      } else if(ch==='\u0003'){ process.stderr.write('\n'); process.exit(130); }
      else if(ch==='\u007f' || ch==='\b'){ s=s.slice(0,-1); }
      else s+=ch;
    });
  });
}

(async ()=>{
  const pass = await readHidden('Admin passcode: ');
  if(!pass || pass.length < 10){
    console.error('Use a passcode of at least 10 characters.');
    process.exit(1);
  }
  console.log(await hashPassword(pass));
})();
