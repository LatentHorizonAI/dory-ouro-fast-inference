'use strict';
// Commands the way a Linux-trained model types them, run in the real Windows shells inside a temp folder.
const {test,done}=require('./h.cjs'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const pc=require('../pc-tools.cjs'),h=require('../shell-habits.cjs');
const dir=fs.realpathSync(fs.mkdtempSync(path.join(require('./h.cjs').TMP,'tmp-habits-')));
const P=n=>path.join(dir,n);
fs.mkdirSync(P('src/deep'),{recursive:true});fs.mkdirSync(P('a b'));
fs.writeFileSync(P('ten.txt'),Array.from({length:10},(_,i)=>'line '+(i+1)).join('\n')+'\n');
fs.writeFileSync(P('src/app.py'),'import sys\ndef main():\n    print("Hello " + sys.argv[1])\n\nmain()\n');
fs.writeFileSync(P('src/deep/other.py'),'def helper():\n    return "Äpfel"\n');
fs.writeFileSync(P('a b/x.py'),'print("in a b")\n');fs.writeFileSync(P('bad.py'),'import sys\nsys.exit(3)\n');
fs.writeFileSync(P('t_ok.py'),'import unittest\nclass T(unittest.TestCase):\n    def test_a(self): self.assertEqual(1,1)\nunittest.main()\n');
fs.writeFileSync(P('t_bad.py'),'import unittest\nclass T(unittest.TestCase):\n    def test_a(self): self.assertEqual(1,2)\nunittest.main()\n');
// The PATH a program started from the desktop gets: no Git Bash tools.
const root=process.env.SystemRoot,clean=(process.env.PATH||process.env.Path||'').split(';').filter(d=>!/\\(?:usr|mingw64|ucrt64)\\bin|\\Git\\bin/i.test(d)).join(';');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toUpperCase()!=='PATH'));env.Path=clean;
const run=(command,o={},extra={})=>pc.execute('run_cli',{command,cwd:dir,...o},{approved:true,env,...extra});
const good=async(command,re,o,extra)=>{const r=await run(command,o,extra);assert.equal(r.ok,true,command+'\n'+JSON.stringify(r));if(re)assert.match(r.stdout,re,command+'\n'+JSON.stringify(r));return r};
const all=async list=>{let i=0;const errors=[];await Promise.all(Array.from({length:3},async()=>{while(i<list.length){const f=list[i++];try{await f()}catch(e){errors.push(String(e.message||e))}}}));if(errors.length)throw Error(errors.length+' of '+list.length+':\n'+errors.join('\n---\n'))};

test('&& and || in PowerShell',()=>all([
 ()=>good('cd src && python app.py "Buy & milk"',/^Hello Buy & milk$/),
 ()=>good('cd "'+P('a b')+'" && python x.py && echo done',/in a b\s+done/),
 ()=>good('python bad.py || echo rescued',/^rescued$/),
 ()=>good('python bad.py && echo no || echo yes',/^yes$/),
 async()=>{const r=await run('python bad.py && echo no');assert.equal(r.exitCode,3);assert.equal(r.stdout,'')},
 async()=>{const r=await run('cd nowhere && python x.py');assert.equal(r.ok,false);assert.match(r.stderr,/Cannot find path .*nowhere/);assert.doesNotMatch((r.stderr+r.stdout).replaceAll(dir,''),/dory/i,r.stderr)},
 async()=>{const r=await run('cd src && python nofile.py');assert.equal(r.ok,false);assert.equal(r.exitCode,2);assert.match(r.stderr,/No such file/)},
 ()=>good('if (Test-Path src) { cd src && python app.py you }',/^Hello you$/),
 ()=>good('echo "a && b" ; echo \'c || d\'',/^a && b\nc \|\| d$/),
 ()=>good('echo one &&\necho two',/^one\ntwo$/),
 ()=>good('echo one && echo two # both',/^one\ntwo$/),
 ()=>good('$x = "a" ; echo $x && echo "$x b" && Get-ChildItem *.txt | Select-Object -ExpandProperty Name',/^a\na b\nten\.txt$/),
 async()=>{const r=await run('(python bad.py && echo a) | Out-String');assert.equal(r.ok,false);assert.match(r.stderr,/&&/)},
 async()=>{const r=await run('echo "unfinished && x');assert.equal(r.ok,false);assert.match(r.stderr,/syntax error/i);assert.doesNotMatch(r.stderr,/dory|scriptblock/i)}
]));
test('a good run with 2>&1 is not called a failure',()=>all([
 async()=>{const r=await good('python t_ok.py 2>&1');assert.match(r.stdout+r.stderr,/Ran 1 test/);assert.doesNotMatch(r.stderr,/At line|CategoryInfo|python :/)},
 async()=>{const r=await run('python t_bad.py 2>&1');assert.equal(r.ok,false);assert.equal(r.exitCode,1);assert.match(r.stderr,/AssertionError: 1 != 2/);assert.doesNotMatch(r.stderr,/At line:|CategoryInfo/)},
 async()=>{const r=await good('python t_ok.py 2>&1 | Select-Object -Last 3');assert.match(r.stdout+r.stderr,/OK/)},
 async()=>{const r=await good('python t_ok.py 2>&1 | tail -3');assert.match(r.stdout+r.stderr,/OK/);assert.doesNotMatch(r.stderr,/CategoryInfo/)},
 async()=>{const r=await good('python t_ok.py 2>&1 && echo after');assert.match(r.stdout,/after/)},
 async()=>{const r=await run('python t_ok.py; cd nowhere');assert.equal(r.ok,false);assert.equal(r.exitCode,1)},
 async()=>{const r=await run('python t_ok.py > out.txt 2>&1; python bad.py');assert.equal(r.exitCode,3)}
]));
test('quotes inside code for another program',()=>all([
 ()=>good('python -c "print(\\"hi there\\")"',/^hi there$/),
 ()=>good('python -c "print(\\"hi\\")"',/^hi$/),
 ()=>good("python -c 'print(\"hi there\")'",/^hi there$/),
 ()=>good('python -c "print(`"hi`")"',/^hi$/),
 ()=>good('python -c "import sys; print(\\"a b\\", \\"c  d\\", sys.argv[1:])" x "y z"',/^a b c  d \['x', 'y z'\]$/),
 ()=>good('python -c "\nimport math\nprint(\\"pi is\\", round(math.pi, 2))\n"',/^pi is 3\.14$/),
 ()=>good('python -c "import json; print(json.dumps({\'a\': 1}))"',/^\{"a": 1\}$/),
 ()=>good('node -e "console.log(\\"n\\" + 1)"',/^n1$/),
 ()=>good('cd src && python -c "import sys; print(\\"x\\", len(sys.argv))"',/^x 1$/),
 ()=>good('cd "'+P('src')+'\\" ; python "app.py" you',/^Hello you$/)
]));
test('Linux programs in PowerShell',()=>all([
 async()=>{const r=await good('ls -la');assert.match(r.stdout,/ten\.txt/)},
 ()=>good('cat ten.txt | head -3',/^line 1\nline 2\nline 3$/),
 ()=>good('head -n 2 ten.txt',/^line 1\nline 2$/),
 ()=>good('tail -2 ten.txt',/^line 9\nline 10$/),
 ()=>good('cat ten.txt | tail -n 1',/^line 10$/),
 ()=>good('wc -l ten.txt',/^10$/),
 ()=>good('cat ten.txt | grep -c line',/^10$/),
 ()=>good('grep -n "def " src/app.py',/^2:def main\(\):$/),
 ()=>good('grep -rn "^def" . --include=*.py',/^\.\\src\\app\.py:2:def main\(\):\n\.\\src\\deep\\other\.py:1:def helper\(\):$/),
 ()=>good('grep -q nothing ten.txt && echo yes || echo no',/^no$/),
 ()=>good('grep "line 7" ten.txt && echo yes || echo no',/^line 7\nyes$/),
 ()=>good('grep nothing ten.txt',/^$/),
 ()=>good('which nosuchprogram 2>/dev/null || echo none',/^none$/),
 ()=>good('grep -i -A 1 "DEF helper" src/deep/other.py',/^def helper\(\):\n    return "Äpfel"$/),
 ()=>good('grep "line 1\\|line 2" ten.txt',/^line 1\nline 2\nline 10$/),
 ()=>good('cat ten.txt | grep -v "line 1"',/^line 2\n[\s\S]*line 9$/),
 ()=>good('find . -name "*.py" -type f | grep src',/^\.\\src\\app\.py\n\.\\src\\deep\\other\.py$/),
 ()=>good('which python',/python\.exe$/i),
 async()=>{const r=await run('which nosuchprogram');assert.equal(r.ok,false);assert.match(r.stderr,/no program called nosuchprogram/)},
 ()=>good('where python',/python\.exe/i),
 async()=>{await good('touch new.txt && ls new.txt');assert.ok(fs.existsSync(P('new.txt')))},
 ()=>good('python3 -c "print(5)"',/^5$/),
 ()=>good('echo hi > /dev/null; echo shown 2>/dev/null',/^shown$/),
 async()=>{await good('mkdir -p src/deep deep1/deep2 "a b/c d"');assert.ok(fs.existsSync(P('deep1/deep2'))&&fs.existsSync(P('a b/c d')))},
 ()=>good('dir /b *.txt',/ten\.txt/),
 ()=>good('cd /d src && dir /b',/app\.py/),
 ()=>good('Get-ChildItem -Recurse -Filter *.py | Where Name -eq "app.py" | % { $_.Name }',/^app\.py$/)
]));
test('home and Desktop paths in a command',()=>all([
 async()=>{const r=await good('Get-Item ~\\Desktop | % FullName');assert.match(r.stdout,/Desktop$/)},
 async()=>{const r=await good('python -c "import sys,os; print(os.path.isdir(sys.argv[1]))" ~/Desktop',/^True$/)},
 async()=>{await good('python -c "import sys,os; print(os.path.isdir(sys.argv[1]))" "'+os.homedir()+'\\Desktop"',/^True$/)},
 async()=>{await good('python -c "import os; print(os.path.isdir(r\''+os.homedir()+'\\Desktop\'))"',/^True$/)},
 async()=>{await good('python -c "import os; print(os.path.isdir(\''+os.homedir().replace(/\\/g,'\\\\')+'\\\\Desktop\'))"',/^True$/)},
 async()=>{const r=await good('echo "%USERPROFILE%" %USERNAME%');assert.equal(r.stdout.toLowerCase(),(os.homedir()+'\n'+process.env.USERNAME).toLowerCase())},
 async()=>{const r=await run('dir "%USERPROFILE%\\Desktop" /ad /b',{shell:'cmd'});assert.doesNotMatch(r.stderr,/not exist|cannot find/i)}
]));
test('cmd',()=>all([
 async()=>{await good('mkdir -p one/two "th ree" && echo made && mkdir -p one/two && echo again',/^made\s+again$/,{shell:'cmd'});assert.ok(fs.existsSync(P('one/two'))&&fs.existsSync(P('th ree')));assert.ok(!fs.existsSync(P('-p')))},
 ()=>good('cd src && python app.py you',/^Hello you$/,{shell:'cmd'}),
 ()=>good('cd src && cat app.py | head -1',/^import sys$/,{shell:'cmd'}),
 ()=>good('python3 -c "print(\\"q\\")" 2>/dev/null',/^q$/,{shell:'cmd'}),
 ()=>good('if exist ten.txt (type ten.txt) else (echo no)',/line 10/,{shell:'cmd'}),
 ()=>good('echo %USERNAME% & dir /b src',/app\.py/,{shell:'cmd'})
]));
test('cd on its own is remembered for the next commands',async()=>{const place={},o=(c,x={})=>pc.execute('run_cli',{command:c,...x},{approved:true,env,place});
 let r=await o('cd "'+dir+'"');assert.equal(r.ok,true);assert.equal(r.cwd,dir);assert.match(r.note,/next commands/);r=await o('cd src');assert.equal(r.cwd,P('src'));
 r=await o('python app.py you');assert.equal(r.stdout,'Hello you');assert.equal(r.cwd,P('src'));r=await o('cd ..');assert.equal(r.cwd,dir);
 await assert.rejects(()=>o('cd nowhere'),/not found/);r=await o('echo x',{cwd:P('src')});assert.equal(r.cwd,P('src'));r=await o('echo x');assert.equal(r.cwd,dir);
 r=await o('cd ~');assert.equal(r.cwd.toLowerCase(),os.homedir().toLowerCase())});
test('what Windows understands stays exactly as it is',()=>{const o={homeDir:'C:\\Users\\Home',moved:{Desktop:'C:\\Users\\Home\\OneDrive\\Desktop'},env:{PATH:'C:\\x',TEMP:'y'}};
 for(const c of ['Get-ChildItem -Path "C:\\a b" -Recurse | Where-Object { $_.Name -like "*.py" }','rm -rf build','Remove-Item x -Recurse -Force','del /q x','git log --oneline -5','git commit -m "a && b"','python -m pytest -q','$a = @{x=1}; $a.x','foreach ($i in 1..3) { "$i%" }','5%2','echo "100% sure" # a || b','Select-String -Path *.py -Pattern "a||b"','@"\nline && more\n"@ | Write-Output','python x.py > out.txt 2>&1','"$(Get-Date -Format "yyyy")"','cp -r a b','C:\\Users\\Home\\Desktop2\\x','npm run dev','where.exe python','$PSVersionTable','cmd /c "a && b"','python "C:\\t\\find.py" -name x','& "C:\\Program Files\\x.exe" -c y',"python -c \"print('hi')\""])assert.equal(h.prepare(c,o).text,c);
 for(const c of ['dir /b /s','del /q x && echo y','for %i in (*.txt) do @echo %i','set A=1 && echo %A%','copy a b','echo ^& x'])assert.deepEqual([h.prepare(c,{...o,shell:'cmd'}).text,h.prepare(c,{...o,shell:'cmd'}).shell],[c,'cmd'])});
test('text files are written without the extra bytes, by functions that come along only then',()=>{const o={homeDir:'C:\\Users\\Home',moved:{},env:{PATH:'C:\\x',TEMP:'y'}};for(const [a,b] of [['@"\nline && more\n"@ | Out-File x.txt','@"\nline && more\n"@ | Out-DoryFile x.txt'],["Set-Content a.txt 'x'","Set-DoryContent a.txt 'x'"],["'x' | sc a.txt; Add-Content -Path b.txt -Value 'Set-Content c'","'x' | Set-DoryContent a.txt; Add-DoryContent -Path b.txt -Value 'Set-Content c'"],['Get-Help Set-Content','Get-Help Set-Content'],['# Set-Content x','# Set-Content x']]){const r=h.prepare(a,o);assert.equal(r.text,b);assert.equal(/function Set-DoryContent/.test([r.extra].flat().join('\n')),a!==b,a)}});
done().then(()=>{fs.rmSync(dir,{recursive:true,force:true});process.exit(process.exitCode)});
