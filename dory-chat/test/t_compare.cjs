'use strict';
// Comparing files the Linux way, a PowerShell typed inside a shell, and single quotes in cmd: run in the real Windows shells.
const {test,done}=require('./h.cjs'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const pc=require('../pc-tools.cjs'),h=require('../shell-habits.cjs');
const dir=fs.realpathSync(fs.mkdtempSync(path.join(require('./h.cjs').TMP,'tmp-compare-'))),P=n=>path.join(dir,n);
fs.mkdirSync(P('a b'));for(const d of ['one/deep','two/deep'])fs.mkdirSync(P(d),{recursive:true});
const put=(n,s)=>fs.writeFileSync(P(n),s);
put('a.txt','hello');put('same.txt','hello');put('a b/x.txt','hello');put('L1.txt','one\ntwo\nthree\nfour\n');put('L2.txt','one\ntwo\n3\nfour\nfive\n');
put('crlf.txt','one\r\ntwo\r\nthree\r\nfour\r\n');put('case.txt','One\nTWO\nthree\nfour\n');put('b1.bin',Buffer.from([1,0,2,3]));put('b2.bin',Buffer.from([1,0,2,4]));put('empty.txt','');
put('one/x.txt','1');put('two/x.txt','2');put('one/same.txt','s');put('two/same.txt','s');put('one/only.txt','o');put('two/deep/d.txt','d');put('bad.py','import sys\nsys.exit(3)\n');
// The PATH a program started from the desktop gets: no Git Bash tools.
const clean=(process.env.PATH||process.env.Path||'').split(';').filter(d=>!/\\(?:usr|mingw64|ucrt64)\\bin|\\Git\\bin/i.test(d)).join(';');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toUpperCase()!=='PATH'));env.Path=clean;
const run=(command,o={})=>pc.execute('run_cli',{command,cwd:dir,...o},{approved:true,env});
const good=async(command,re,o)=>{const r=await run(command,o);assert.equal(r.ok,true,command+'\n'+JSON.stringify(r));assert.match(r.stdout,re,command+'\n'+JSON.stringify(r));return r};
const all=async list=>{let i=0;const errors=[];await Promise.all(Array.from({length:3},async()=>{while(i<list.length){const f=list[i++];try{await f()}catch(e){errors.push(String(e.message||e))}}}));if(errors.length)throw Error(errors.length+' of '+list.length+':\n'+errors.join('\n---\n'))};
const cmd={shell:'cmd'},q=n=>"'"+P(n)+"'",dq=n=>'"'+P(n)+'"';

test('diff compares files',()=>all([
 ()=>good('diff a.txt same.txt',/^Both files are identical\.$/),
 ()=>good('diff '+P('a.txt')+' '+P('same.txt'),/^Both files are identical\.$/,cmd),
 ()=>good('diff "'+P('a.txt').replaceAll('\\','/')+'" "'+P('a b/x.txt')+'"',/identical/),
 ()=>good('diff L1.txt L2.txt',/^3c3\n< three\n---\n> 3\n4a5\n> five$/),
 ()=>good('diff -u L2.txt L1.txt',/^3c3\n< 3\n---\n> three\n5d4\n< five$/),
 ()=>good('diff a.txt same.txt && echo same || echo different',/identical\.\nsame$/),
 ()=>good('diff -q L1.txt L2.txt && echo same || echo different',/^The files are different \(19 and 20 bytes\)\.\ndifferent$/),
 ()=>good('diff L1.txt L2.txt > d.txt; Get-Content d.txt -TotalCount 1',/^3c3$/),
 ()=>good('if (diff a.txt same.txt) { "differ" } else { "equal" }',/equal$/),
 ()=>good('if (diff L1.txt L2.txt) { "differ" } else { "equal" }',/^differ$/),
 ()=>good('cd "a b"; diff x.txt ..\\a.txt',/identical/),
 ()=>good('diff L1.txt crlf.txt',/^The words are the same\. Only spaces, line ends or the encoding differ \(19 and 23 bytes\)\.$/),
 ()=>good('diff L1.txt case.txt',/^1,2c1,2\n< one\n< two\n---\n> One\n> TWO$/),
 ()=>good('diff -i L1.txt case.txt && echo ok',/ok$/),
 ()=>good('diff b1.bin b2.bin',/^The files are different \(4 and 4 bytes\)\.$/),
 ()=>good('cmp b1.bin b1.bin',/identical/),
 ()=>good('diff empty.txt a.txt',/^0a1\n> hello$/),
 ()=>good('diff -r one two',/^Only in the second: deep\\d\.txt\nOnly in the first: only\.txt\nDifferent: x\.txt$/),
 ()=>good('diff one two',/^Only in the first: only\.txt\nDifferent: x\.txt$/),
 ()=>good('diff -r one one',/^Both folders hold the same 3 files\.$/),
 async()=>{const r=await run('diff a.txt nofile.txt');assert.equal(r.ok,false);assert.match(r.stderr,/^diff : There is no file or folder called nofile\.txt\.$/)},
 async()=>{const r=await run('diff a.txt one',cmd);assert.equal(r.ok,false);assert.match(r.stderr,/One of them is a file and the other a folder/);assert.doesNotMatch(r.stderr,/dory/i)},
 ()=>good('diff a.txt nofile.txt || echo missing',/^missing$/),
 ()=>good('fc a.txt same.txt',/no differences/i),
 ()=>good('Compare-Object (Get-Content L1.txt) (Get-Content L2.txt) | % { $_.InputObject }',/^3\nfive\nthree$/),
 ()=>good('diff (Get-Content L1.txt) (Get-Content L2.txt) | % { $_.InputObject }',/^3\nfive\nthree$/),
 ()=>good('sha256sum a.txt',/^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  a\.txt$/),
 ()=>good('md5sum a.txt same.txt',/^5d41402abc4b2a76b9719d911017c592  a\.txt\n5d41402abc4b2a76b9719d911017c592  same\.txt$/,cmd)
]));
test('a PowerShell typed inside a shell',()=>all([
 // The three that Dory lost six steps with.
 ()=>good("powershell -Command '$a = Get-Content "+dq('a.txt')+' -Raw; $b = Get-Content '+dq('same.txt')+' -Raw; if ($a -eq $b) { "Files are identical" } else { "Files differ" }\'',/^Files are identical$/),
 ()=>good("powershell -Command '$a = Get-Content "+dq('a.txt')+' -Raw; $b = Get-Content '+dq('L1.txt')+' -Raw; if ($a -eq $b) { "Files are identical" } else { "Files differ" }\'',/^Files differ$/,cmd),
 ()=>good('powershell -Command "$a = Get-Content '+q('a.txt')+'; $b = Get-Content '+q('same.txt')+'; if ($a -eq $b) { \'same words\' }"',/^same words$/),
 ()=>good('powershell -Command "Get-Content '+q('a.txt')+' | Out-String" ',/^hello$/),
 ()=>good('powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem *.bin | ForEach-Object { $_.Name }"',/^b1\.bin\nb2\.bin$/),
 ()=>good('powershell -Command "Write-Output \\"two  words\\""',/^two  words$/),
 ()=>good('powershell -Command "Write-Output `"$(1+1) `$x`""',/^2$/),
 ()=>good('powershell "Get-Date -Format yyyy"',/^20\d\d$/),
 ()=>good("powershell -Command \"Write-Output '$env:USERNAME'\"",new RegExp('^'+os.userInfo().username+'$','i')),
 ()=>good("powershell -Command \"Write-Output '%USERNAME%'\"",new RegExp('^'+os.userInfo().username+'$','i'),cmd),
 ()=>good("powershell -Command 'Write-Output ''it is'''",/^it is$/),
 ()=>good('powershell -Command "1`n2"',/^1\n2$/),
 ()=>good('pwsh -Command "Get-Location | % Path"',/tmp-compare-/),
 async()=>{const r=await run('powershell -Command "python bad.py"');assert.equal(r.exitCode,3)},
 async()=>{const r=await run('powershell -Command "Get-Item nofile.txt"');assert.equal(r.ok,false);assert.match(r.stderr,/Cannot find path .*nofile\.txt/)},
 // Not the whole command: the second PowerShell stays, but gets its quotes.
 ()=>good("cd one; powershell -Command 'Write-Output \"two  words\"'",/^two  words ?$/),
 ()=>good("$n = 5; powershell -Command \"Write-Output $n\"",/^5$/),
 ()=>good("powershell -Command 'Write-Output \"a  b\"' | ForEach-Object { \"[$($_.Trim())]\" }",/^\[a  b\]$/)
]));
test('single quotes around code in cmd',()=>all([
 ()=>good("python -c 'print(\"a > b\")'",/^a > b$/,cmd),
 ()=>good("python -c 'import sys; print(len(sys.argv), \"%d%%\" % 5)' x",/^2 5%$/,cmd),
 ()=>good("cd one && python -c 'print(1)' && dir /b x.txt",/./,cmd),
 ()=>good("python -c 'print(2^3)'",/^1$/,cmd),
 ()=>good("echo 'as it is'",/^'as it is'$/,cmd)
]));
test('what is not meant stays exactly as it is',()=>{const o={homeDir:'C:\\Users\\Home',moved:{},env:{PATH:'C:\\x',TEMP:'y'},existsFn:()=>false};
 for(const c of ['diff $a $b','diff (gc a) (gc b)','Compare-Object (gc a) (gc b)','$x | diff $y','Get-Process | fc','git diff a.txt b.txt','powershell -File x.ps1','powershell -Command { Get-Date }','powershell -Command Get-Date','powershell -EncodedCommand AAAA','powershell -NoExit -Command "x"',
  'powershell -Command "a" ; echo "b"','powershell -Command "Get-Content "C:\\a b\\x.txt""','powershell -Version 2 -Command "x"','echo "diff a b"','# diff a b','npm run diff a b','python diff.py a b'])assert.equal(h.prepare(c,o).text,c);
 for(const c of ['git commit -m "two words"','python -c "print(1)"','python a.py \'x\'','echo it\'s','fc a.txt b.txt','for %i in (1) do python -c \'print(1)\'',"python -c 'print(1)' ^& x"])assert.deepEqual([h.prepare(c,{...o,shell:'cmd'}).text,h.prepare(c,{...o,shell:'cmd'}).shell],[c,'cmd'],c);
 assert.equal(h.prepare("git commit -m 'two words'",{...o,shell:'cmd'}).shell,'powershell');
 assert.equal(h.prepare('x || diff -r a b',o).text.includes("Compare-DoryFile '-r' a b"),true);
 assert.equal(h.prepare('diff a b',{...o,env:{PATH:'C:\\y'},existsFn:f=>/diff\.exe$/i.test(f)}).text,'diff.exe a b');
 const p=h.prepare('pwsh -c "$x"',{...o,env:{PATH:'C:\\y'},existsFn:f=>/pwsh\.exe$/i.test(f)});assert.equal(p.text,'pwsh -c "$x"')});
// Whatever two files hold: the lines shown must turn the first into the second.
test('the differences shown are right for any two files',async()=>{
 let seed=7;const rnd=n=>(seed=(seed*1103515245+12345)%2147483648,Math.floor(seed/65536)%n),words=['alpha','beta','gamma','delta','}','','  x = 1','{','end'],pairs=[];
 for(let k=0;k<120;k++){const x=Array.from({length:rnd(14)},()=>words[rnd(words.length)]);let y=[];for(const l of x){const w=rnd(6);if(w===0)continue;if(w===1)y.push(words[rnd(words.length)]);y.push(w===2?words[rnd(words.length)]:l)}if(rnd(5)===0)y=Array.from({length:rnd(14)},()=>words[rnd(words.length)]);pairs.push([x,y]);put('p'+k+'.txt',x.map(l=>l+'\n').join(''));put('q'+k+'.txt',y.map(l=>l+'\n').join(''))}
 const r=await run('foreach ($i in 0..119) { "== $i"; diff "p$i.txt" "q$i.txt" *>&1 | Out-File -Append all.txt -Width 200; "== $i" | Out-File -Append all.txt }',{timeout_ms:120000});assert.equal(r.ok,true,JSON.stringify(r));
 const parts=fs.readFileSync(P('all.txt'),'utf8').replace(/\r\n/g,'\n').split(/^== \d+\n/m);
 pairs.forEach(([x,y],k)=>{const text=parts[k];if(x.join('\n')===y.join('\n')&&x.length===y.length)return assert.match(text,/identical/);
  const out=[];let at=0;const lines=text.split('\n');
  for(let i=0;i<lines.length;){const m=/^(\d+)(?:,(\d+))?([acd])(\d+)(?:,(\d+))?$/.exec(lines[i]);if(!m){assert.equal(lines[i],'',k+': '+text);i++;continue}i++;
   const from=m[3]==='a'?+m[1]:+m[1]-1;while(at<from)out.push(x[at++]);
   if(m[3]!=='a')for(let n=(+(m[2]||m[1]))-(+m[1])+1;n--;at++)assert.equal(lines[i++],'< '+x[at],k+': '+text);
   if(m[3]==='c')assert.equal(lines[i++],'---');
   if(m[3]!=='d')for(let n=(+(m[5]||m[4]))-(+m[4])+1;n--;)out.push(lines[i++].slice(2))}
  while(at<x.length)out.push(x[at++]);assert.deepEqual(out,y,k+': '+JSON.stringify([x,y])+'\n'+text)})});
done().then(()=>{fs.rmSync(dir,{recursive:true,force:true});process.exit(process.exitCode)});
