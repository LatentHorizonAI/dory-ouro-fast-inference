'use strict';
// The check of Python programs: mistakes that only show on a click are found, and good programs pass.
// Most of these programs come from the other Dory app's tests (claude-dory-evict-rattle-1227). No window is opened.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{EventEmitter}=require('node:events');
const {test:one,done}=require('./h.cjs');const pc=require('../pc-tools.cjs');
const dir=fs.mkdtempSync(path.join(require('./h.cjs').TMP,'tmp-python-')),P=n=>path.join(dir,n),own=new Map();
const test=(name,o,f)=>one(name,()=>(f||o)({test:async(n,g)=>{try{await g()}catch(e){e.message=n+': '+e.message;throw e}}}));
const opts=(more={})=>({approved:true,ownFiles:own,reply:'r1',backupDir:P('backup'),...more});
let n=0;
const save=(text,more)=>pc.execute('write_pc_file',{path:P('p'+ ++n+'.pyw'),content:text},opts(more));
const wrong=async(text,...parts)=>{const r=await save(text);assert.equal(r.ok,false,text);assert.equal(r.saved,true);for(const p of parts)assert.match(r.error,p);return r};
const right=async text=>{const r=await save(text);assert.equal(r.ok,true,text+'\n=> '+r.error);assert.equal(r.note,undefined)};
const head = 'import tkinter as tk\nfrom tkinter import ttk\nroot = tk.Tk()\ne = tk.Entry(root)\n';
const inClass = body => 'import tkinter as tk\nclass App(tk.Tk):\n    def __init__(self):\n        super().__init__()\n        self.e = tk.Entry(self)\n' + body + '\nApp().mainloop()\n';
const at = (text, spaces) => text.split('\n').map(l => ' '.repeat(spaces) + l).join('\n');

test('a key or button whose function takes the wrong number of values', { concurrency: 4 }, async t => {
  await t.test('Enter key', () => wrong(head + 'def add():\n    e.delete(0, "end")\ne.bind("<Return>", add)\nroot.mainloop()\n', /line 7: when <Return> happens, add is given the event, but it takes nothing\. Write def add\(event=None\):/));
  await t.test('Enter key in a class', () => wrong(inClass(at('self.e.bind("<Return>", self.add)', 8) + '\n' + at('def add(self):\n    self.e.delete(0, "end")', 4)), /Write def add\(self, event=None\):/));
  await t.test('Enter key with a lambda', () => wrong(head + 'def add():\n    pass\ne.bind("<Return>", lambda: add())\nroot.mainloop()\n', /lambda event: \.\.\./));
  await t.test('button that needs a value', () => wrong(head + 'def press(key):\n    e.insert("end", key)\ntk.Button(root, text="1", command=press).pack()\nroot.mainloop()\n', /when it is clicked, press is given nothing, but it needs 1 value\. Use lambda: press\(\.\.\.\)/));
  await t.test('button that runs at once', () => wrong(head + 'def clear():\n    e.delete(0, "end")\nttk.Button(root, text="Clear", command=clear()).pack()\nroot.mainloop()\n', /clear\(\) runs at once here, not when it is clicked\. Write clear instead/));
  await t.test('button that runs at once with a value', () => wrong(head + 'def press(k):\n    e.insert("end", k)\ntk.Button(root, text="1", command=press("1")).pack()\nroot.mainloop()\n', /Write lambda: press\('1'\) instead/));
  await t.test('clock that calls itself at once', () => wrong(head + 'def tick():\n    root.after(1000, tick())\ntick()\nroot.mainloop()\n', /tick\(\) runs at once here, not when the time is up/));
  await t.test('closing the window', () => wrong(head + 'def close(event):\n    root.destroy()\nroot.protocol("WM_DELETE_WINDOW", close)\nroot.mainloop()\n', /when the window is closed, close is given nothing, but it needs 1 value/));
  await t.test('thread', () => wrong('import threading\ndef work():\n    print("x")\nthreading.Thread(target=work()).start()\n', /runs at once here, not when the thread starts/));
});

test('names and parts that do not exist', { concurrency: 4 }, async t => {
  await t.test('forgotten import', () => wrong(head + 'def hi():\n    messagebox.showinfo("Hi", "Hello")\ntk.Button(root, command=hi).pack()\nroot.mainloop()\n', /line 6: "messagebox" is not defined here\. Add this line first: from tkinter import messagebox/));
  await t.test('forgotten module', () => wrong('def roll():\n    return random.randint(1, 6)\nprint(roll())\n', /Add this line first: import random/));
  await t.test('only known in another function', () => wrong('import tkinter as tk\ndef build():\n    box = tk.Listbox(root)\n    box.pack()\ndef add():\n    box.insert("end", "x")\nroot = tk.Tk()\nbuild()\ntk.Button(root, command=add).pack()\nroot.mainloop()\n', /line 6: "box" is not defined here\. It only exists inside build\(\)/));
  await t.test('spelling', () => wrong('def main():\n    total_price = 3\n    print(totl)\ntotal = 1\nmain()\n', /Did you mean total\?/));
  await t.test('in another part of tkinter', () => wrong(head + 'def pick():\n    c = tk.askcolor()\ntk.Button(root, command=pick).pack()\nroot.mainloop()\n', /line 6: tk has no "askcolor"\. It is in tkinter\.colorchooser\. Add this line first: from tkinter import colorchooser and then use colorchooser\.askcolor/));
  await t.test('imported from the wrong part', () => wrong('from tkinter import Tk, askcolor, showinfo\nroot = Tk()\nroot.mainloop()\n', /tkinter has no "askcolor"\. It is in tkinter\.colorchooser/, /tkinter has no "showinfo"\. It is in tkinter\.messagebox/));
  await t.test('used without the module in front', () => wrong(head + 'l = Listbox(root)\ndef hi():\n    showinfo("a", "b")\ntk.Button(root, command=hi).pack()\nroot.mainloop()\n', /"Listbox" is not defined here\. It is in tkinter: use tk\.Listbox/, /"showinfo" is not defined here\. It is in tkinter\.messagebox/));
  await t.test('self', () => wrong(inClass(at('def clear(self):\n    self.entry_box.delete(0, "end")', 4)), /self\.entry_box does not exist: nothing in this program sets it/));
  await t.test('self, spelling', () => wrong(inClass(at('def add(self):\n    self.itmes.append(1)\ndef load(self):\n    self.items = []', 4)), /Did you mean self\.items\?/));
});

test('a change that never leaves the function', { concurrency: 4 }, async t => {
  const inside = body => 'import tkinter as tk\ndef main():\n    root = tk.Tk()\n    c = tk.Canvas(root)\n    x = 0\n    size = 3\n' + at(body, 4) + '\n    root.mainloop()\nmain()\n';
  await t.test('nonlocal is missing', () => wrong(inside('def move(event):\n    c.create_line(x, 0, event.x, 0, width=size)\n    x = event.x\nc.bind("<B1-Motion>", move)'), /line 8: move\(\) stops here, because it changes x from outside without saying so\. Write this as the first line of move\(\): nonlocal x/));
  await t.test('global is missing', () => wrong('count = 0\ndef up():\n    count += 1\n    print(count)\nup()\n', /line 3: up\(\) stops here, because it changes count from outside without saying so\. Write this as the first line of up\(\): global count/));
  await t.test('nothing outside changes', () => wrong(inside('def bigger():\n    size = 9\ndef draw(event):\n    c.create_line(0, 0, event.x, 0, width=size)\ntk.Button(root, command=bigger).pack()\nc.bind("<B1-Motion>", draw)'), /line 8: bigger\(\) gives size a new value only for itself, and nothing outside changes\..*nonlocal size/));
  await t.test('both at once are named together', () => wrong('a = b = 0\ndef f():\n    print(a, b)\n    a = 1\n    b = 2\nf()\n', /it changes a, b from outside.*global a, b/));
  await t.test('a name of Python itself', () => wrong('def f():\n    print("x")\n    print = 3\nf()\n', /print is a function of Python itself.*Choose another name/));
  await t.test('nonlocal without anything outside', () => wrong('def f():\n    nonlocal x\n    x = 1\nf()\n', /no binding for nonlocal 'x' found/));
});

test('parts of a window that work differently', { concurrency: 4 }, async t => {
  await t.test('saving a canvas', () => wrong(head + 'c = tk.Canvas(root)\ndef save():\n    data = c.tobitmap()\ntk.Button(root, command=save).pack()\nroot.mainloop()\n', /line 7: c is a Canvas, and that has no "tobitmap"\.[\s\S]*\n    (?:ImageGrab\.grab\(window=c\.|save_picture\(c, )/));
  await t.test('text of a label', () => wrong(head + 'l = ttk.Label(root)\ndef go():\n    l.set("x")\ntk.Button(root, command=go).pack()\nroot.mainloop()\n', /l is a Label, and that has no "set"\. Use l\.config\(text=value\)/));
  await t.test('emptying an entry', () => wrong(inClass(at('def go(self):\n    self.e.clear()', 4)), /self\.e is a Entry, and that has no "clear"\. Use self\.e\.delete\(0, "end"\)/));
  await t.test('adding to a list', () => wrong(head + 'box = tk.Listbox(root)\nbox.append("x")\n', /Use box\.insert\("end", value\)/));
  await t.test('pack gives nothing back', () => wrong('import tkinter as tk\nroot = tk.Tk()\ne = tk.Entry(root).pack()\ndef go():\n    print(e.get())\ntk.Button(root, command=go).pack()\nroot.mainloop()\n', /line 3: e stays empty, because pack\(\) gives nothing back\. Write two lines: e = tk\.Entry\(\.\.\.\) and then e\.pack\(\.\.\.\)/));
  await t.test('colour picker, one name', () => wrong(head + 'from tkinter import colorchooser\ndef pick():\n    c = colorchooser.askcolor()\n    if c:\n        e.config(bg=c)\ntk.Button(root, command=pick).pack()\nroot.mainloop()\n', /askcolor\(\) gives back .* only the second part .* c = colorchooser\.askcolor\(\)\[1\]/));
  await t.test('colour picker, second name taken for "OK"', () => wrong(head + 'from tkinter import colorchooser\ndef pick():\n    c, ok = colorchooser.askcolor()\n    if ok:\n        e.config(bg=c)\ntk.Button(root, command=pick).pack()\nroot.mainloop()\n', /Write c = colorchooser\.askcolor\(\)\[1\]/));
  await t.test('number box', () => wrong(head + 'def size(v):\n    print(v)\nb = tk.Spinbox(root, from_=1, to=9)\nb.config(command=lambda v: size(v))\n', /when it is clicked, this lambda is given nothing, but it needs 1 value/));
});

test('good programs pass', { concurrency: 4 }, async t => {
  const good = {
    'names of its own': 'x = 1\ndef f():\n    x = 2\n    return x\ndef g(x):\n    x += 1\n    return x\ndef h():\n    for x in range(3):\n        print(x)\n    x = 5\nprint(x, f(), g(1), h())\n',
    'set in the round before': 'def f(rows):\n    first = True\n    for r in rows:\n        if not first:\n            print(last)\n        last = r\n        first = False\nlast = 0\nf([1, 2])\nprint(last)\n',
    'nonlocal and global are there': head + 'n = 0\ndef up(event=None):\n    global n\n    n += 1\ndef outer():\n    k = 0\n    def inner():\n        nonlocal k\n        k += 1\n        return k\n    return inner\ne.bind("<Key>", up)\nouter()()\nroot.mainloop()\n',
    'tries whether a name is there': 'try:\n    old\nexcept NameError:\n    old = 1\ndef f():\n    try:\n        print(old)\n        old = 2\n    except UnboundLocalError:\n        pass\nf()\n',
    'window parts used rightly': head + 'c = tk.Canvas(root)\nc.pack()\nimg = tk.PhotoImage(width=9, height=9)\nc.create_image(0, 0, image=img, anchor="nw")\nimg.put("#ff0000", to=(0, 0, 3, 3))\ndef save():\n    img.write("x.png", format="png")\n    c.postscript(file="x.ps")\nl = tk.Label(root)\nl["text"] = "x"\nl.config(text="y")\nb = tk.Spinbox(root, from_=1, to=9, command=save)\nb.config(command=save)\nroot.title("x")\nroot.mainloop()\n',
    'colour picker used rightly': head + 'from tkinter import colorchooser\nfrom tkinter.colorchooser import askcolor\ndef one():\n    c = colorchooser.askcolor()[1]\n    if c:\n        e.config(bg=c)\ndef two():\n    c = askcolor(title="x")\n    if c[1]:\n        e.config(bg=c[1])\ndef three():\n    rgb, name = askcolor()\n    if name:\n        e.config(bg=name)\n        print(rgb)\ndef four():\n    c = askcolor()\n    if c:\n        rgb, name = c\n        e.config(bg=name)\nfor f in (one, two, three, four):\n    tk.Button(root, command=f).pack()\nroot.mainloop()\n',
    'a part with extra functions': 'import tkinter as tk, os\nclass Board(tk.Canvas):\n    def clear(self):\n        self.delete("all")\nclass App(tk.Tk):\n    def __init__(self):\n        super().__init__()\n        self.path = tk.Entry(self)\n        self.board = Board(self)\n        self.box = None\n    def build(self):\n        self.box = tk.Listbox(self)\n        self.box.insert("end", os.path.join("a", "b"))\n        self.board.clear()\n        self.eval("tk::PlaceWindow . center")\nApp().build()\n',
    'one name, two kinds of parts': 'import tkinter as tk\nroot = tk.Tk()\ndef make(many):\n    w = tk.Text(root) if many else tk.Entry(root)\n    w.pack()\n    return w\nfield = make(True)\nfield.see("end")\nw = tk.Label(root)\nw = tk.Listbox(root)\nw.insert("end", "x")\nroot.mainloop()\n',
    'event with a default': head + 'def add(event=None):\n    e.delete(0, "end")\ne.bind("<Return>", add)\ntk.Button(root, command=add).pack()\nroot.bind("<Escape>", lambda _: root.destroy())\nroot.mainloop()\n',
    'values through lambda and partial': 'from functools import partial\n' + head + 'def press(k):\n    e.insert("end", k)\nfor k in "123":\n    tk.Button(root, text=k, command=lambda k=k: press(k)).pack()\ntk.Button(root, command=partial(press, "0")).pack()\nroot.mainloop()\n',
    'a function that makes the handler': head + 'def handler(k):\n    def go(event=None):\n        e.insert("end", k)\n    return go\ntk.Button(root, command=handler("1")).pack()\ne.bind("<Key>", handler("2"))\nroot.mainloop()\n',
    'after with values, scale, trace': head + 'def step(n, m=1):\n    root.after(50, step, n + m)\ndef moved(value):\n    print(value)\nv = tk.StringVar()\nv.trace_add("write", lambda *a: None)\ntk.Scale(root, command=moved).pack()\nstep(0)\nroot.mainloop()\n',
    'star import': 'from tkinter import *\nroot = Tk()\nl = Label(root, text="x", bg="white")\nl.pack(side=LEFT)\nroot.mainloop()\n',
    'global, nonlocal, comprehensions, walrus, except, with': 'import json\ncount = 0\ndef up():\n    global count, made_here\n    count += 1\n    made_here = [x * y for x in range(3) for y in range(x)]\n    if (n := len(made_here)) > 2:\n        print(n)\n    try:\n        with open("x") as f:\n            json.load(f)\n    except OSError as err:\n        print(err)\nup()\nprint(made_here, __file__, __name__)\n',
    'functions used before they are written': 'def a():\n    return b()\ndef b():\n    return 1\nprint(a())\n',
    'self through base classes and setattr': 'import threading, socketserver\nclass H(socketserver.StreamRequestHandler):\n    def handle(self):\n        print(self.rfile, self.client_address, self.server)\nclass T(threading.Thread):\n    def run(self):\n        print(self.name, self._target)\nclass P:\n    def __init__(self, **k):\n        for a, b in k.items():\n            setattr(self, a, b)\n    def show(self):\n        print(self.colour)\nT(daemon=True).start()\nP(colour="red").show()\n',
    'parts set from outside, dataclass, enum, property': 'from dataclasses import dataclass, field\nfrom enum import Enum\n@dataclass\nclass Item:\n    name: str\n    tags: list = field(default_factory=list)\n    def show(self):\n        return self.name + str(self.tags)\nclass Colour(Enum):\n    RED = 1\n    def low(self):\n        return self.name.lower() + str(self.value)\nclass Box:\n    @property\n    def size(self):\n        return 3\n    def show(self):\n        return self.size, self.owner\nb = Box()\nb.owner = "me"\nprint(Item("a").show(), Colour.RED.low(), b.show())\n',
    'a method named like the function': 'import tkinter as tk\ndef save(path):\n    print(path)\nclass App(tk.Tk):\n    def __init__(self):\n        super().__init__()\n        tk.Button(self, command=self.save).pack()\n        self.bind("<Control-s>", self.save)\n    def save(self, *_):\n        save("x")\nApp().mainloop()\n',
    'other systems': 'import os, sys, signal\nif sys.platform != "win32":\n    os.fork()\nelse:\n    os.startfile\nif os.name == "posix":\n    signal.pause()\ntry:\n    import readline\nexcept ImportError:\n    readline = None\nprint("ok")\n',
    'canvas and tags': head + 'c = tk.Canvas(root)\nc.pack()\ndef hit(event):\n    print(event.x)\nc.tag_bind("ball", "<Button-1>", hit)\nroot.bind_all("<space>", hit)\nroot.protocol("WM_DELETE_WINDOW", root.destroy)\nroot.mainloop()\n',
    'a function called top': 'class M:\n    def top(self, which):\n        return self, which\nprint(M().top(1))\n'
  };
  for (const [name, text] of Object.entries(good)) await t.test(name, () => right(text));
});

// ---- Options
const W='import tkinter as tk\nfrom tkinter import ttk\nroot = tk.Tk()\n';
test('options that do not exist',async()=>{
 await wrong(W+'ttk.Button(root, text="x", bg="red").pack()\n',/line 4: ttk\.Button has no option "bg"\. tk\.Button has it: use tk\.Button here/);
 await wrong(W+'def go():\n    pass\nb = tk.Button(root, text="x",\n              onclick=go)\nb.pack()\n',/line 7: tk\.Button has no option "onclick"\. Use command\./);
 await wrong(W+'tk.Entry(root, placeholder="Name").pack()\n',/has no option "placeholder"\. Write the hint into a Label/);
 await wrong(W+'b = tk.Label(root)\nb.grid(row=0, side="left")\nb.grid(row=0, weight=1)\n',/line 5: b\.grid\(\) has no option "side"\. Use sticky="nsew"/,/line 6: b\.grid\(\) has no option "weight"\. Write it for the frame/);
 await wrong(W+'tk.Label(root).pack(row=1)\n',/label\.pack\(\) has no option "row"\. That belongs to grid\(\)/);
 await wrong(W+'c = tk.Canvas(root)\nc.create_rectangle(0, 0, 5, 5, color="red")\nc.itemconfig(1, colour="red")\n',/line 5: c\.create_rectangle\(\) has no option "color"\. Use fill\./,/line 6: c\.itemconfig\(\) has no option "colour"/);
 await wrong(W+'l = tk.Label(root)\nl["txt"] = "a"\nl.config(size=20)\nroot.config(title="T")\n',/line 5: l has no option "txt"\. Use text\./,/line 6: l has no option "size"\. Use font=\("Segoe UI", 12\)\./,/line 7: root has no option "title"\. Write root\.title\("\.\.\."\) instead/);
 await wrong('from tkinter import *\nfrom tkinter.ttk import *\nroot = Tk()\nButton(root, bg="red").pack()\n',/Button has no option "bg"/);
 await wrong('from tkinter import *\nroot = Tk(title="x")\n',/Tk\(\) has no option "title"/);
 await wrong(W+'class A:\n    def __init__(self):\n        self.e = ttk.Entry(root, text="5")\n        self.e.pack()\nA()\n',/line 6: ttk\.Entry\(text=\.\.\.\) shows nothing\. Write this after it: self\.e\.insert\(0, '5'\)/)});
test('a canvas saved as a picture',async()=>{const C=W+'c = tk.Canvas(root)\nc.pack()\n';
 await wrong(C+'c.postscript(file="a.eps", resolution=150)\n',/line 6: c\.postscript\(\) has no option "resolution"\. [\s\S]*\n(?:ImageGrab\.grab\(window=c\.winfo_id\(\)\)\.save\(path\)|save_picture\(c, path\))/);
 await wrong(C+'from tkinter import filedialog\ndef save():\n    f = filedialog.asksaveasfilename(defaultextension=".png")\n    c.postscript(file=f)\ntk.Button(root, command=save).pack()\n',/line 9: postscript\(\) writes a PostScript file, whatever its name ends with/);
 await right(C+'c.postscript(file="a.eps", colormode="color")\n')});
test('saving what is on a canvas',async()=>{const C='import tkinter as tk\nfrom tkinter import filedialog\nroot = tk.Tk()\nc = tk.Canvas(root)\nc.pack()\n',S=C+'def save():\n    f = filedialog.asksaveasfilename(defaultextension=".png")\n';
 const lines=/ Write these (?:two lines there instead\. They save exactly what the canvas shows|lines there instead\. They copy the drawing into a picture):\n( +)(?:from PIL import ImageGrab\n +ImageGrab\.grab\(window=c\.winfo_id\(\)\)\.save\(\w+\)|def save_picture\(c, path\):)\n/;
 let r=await wrong(S+'    if f:\n        c.save(f)\ntk.Button(root, command=save).pack()\n',/line 9: c is a Canvas, and that has no "save"\./,lines);assert.equal(lines.exec(r.error)[1].length,8);assert.match(r.error,/\n        (?:ImageGrab\.grab\(window=c\.winfo_id\(\)\)\.save\(f\)|save_picture\(c, f\))\nFix it with edit_pc_file/);
 // The lines work as they are, and the check has nothing to say about them.
 const block=r.error.slice(r.error.indexOf('\n',r.error.indexOf('Write these'))+1,r.error.lastIndexOf('\nFix it'));await right(S+'    if f:\n'+block+'\ntk.Button(root, command=save).pack()\n');
 await wrong(S+'    img = tk.PhotoImage(width=9, height=9)\n    c.create_image(0, 0, image=img)\n    c.image = img\n    img.write(f, format="png")\nsave()\n',/line 11: Nothing is ever drawn into img, so the saved picture is empty\./,lines);
 await right(S+'    img = tk.PhotoImage(width=9, height=9)\n    img.put("red", to=(0, 0, 3, 3))\n    img.write(f, format="png")\nsave()\n');await right(S+'    img = tk.PhotoImage(file="a.png")\n    img.write(f, format="png")\nsave()\n');await right(S+'    img = tk.PhotoImage(width=9, height=9)\n    paint(img)\n    img.write(f)\ndef paint(p):\n    p.put("red", to=(0, 0, 3, 3))\nsave()\n');
 await wrong(S+'    img = tk.PhotoImage(width=9, height=9)\n    c.create_image(0, 0, image=img)\n    img.save(f, "PNG")\nsave()\n',/line 10: img is a PhotoImage, and that has no "save"\. Nothing is drawn into it either\./,lines);
 await wrong(S+'    img = tk.PhotoImage(file="a.png")\n    img.save(f)\nsave()\n',/line 9: img is a PhotoImage, and that has no "save"\. Use img\.write\(path, format="png"\)\./);
 if(!/ImageGrab/.test(r.error))return;            // the rest needs Pillow
 await right('from PIL import ImageGrab\n'+S+'    if c.bbox("all"):\n        ImageGrab.grab(window=c.winfo_id()).save(f)\nc.bind("<B1-Motion>", lambda e: c.create_line(e.x, e.y, e.x + 1, e.y))\nsave()\n');
 await wrong('from PIL import Image\n'+S+'    Image.new("RGB", (9, 9), "white").save(f)\nsave()\n',/line 9: Nothing is ever drawn into this picture/);
 await right('from PIL import Image, ImageDraw\n'+S+'    img = Image.new("RGB", (9, 9), "white")\n    ImageDraw.Draw(img).line((0, 0, 5, 5), fill="red")\n    img.save(f)\nsave()\n');
 await wrong('from PIL import ImageGrab\n'+S+'    ImageGrab.grab(c.bbox("all")).save(f)\nsave()\n',/line 9: bbox\(\) counts from the corner of the canvas/);
 await right('from PIL import ImageGrab\n'+S+'    ImageGrab.grab().save(f)\nsave()\n');
 await wrong('from PIL import ImageGrab\n'+S+'    ImageGrab.grab().save(f)\nc.bind("<B1-Motion>", lambda e: c.create_line(e.x, e.y, e.x + 1, e.y))\nsave()\n',/line 9: ImageGrab\.grab\(\) takes a picture of the whole screen, not of the drawing\./,lines);
 await right('import ctypes\nfrom PIL import ImageGrab\nctypes.windll.shcore.SetProcessDpiAwareness(1)\n'+S+'    x, y = c.winfo_rootx(), c.winfo_rooty()\n    ImageGrab.grab((x, y, x + 5, y + 5)).save(f)\nsave()\n');
 if(!process.env.PATH.toLowerCase().includes('gs\\'))await wrong('from PIL import Image\n'+S+'    c.postscript(file="t.eps")\n    Image.open("t.eps").save(f)\nsave()\n',/line 9: Pillow can only read what postscript\(\) writes with the program Ghostscript/,/\.save\(f\)|save_picture\(c, f\)/)});
test('a finding keeps its lines, and old findings stay out',async()=>{const f=P('art.pyw'),old='import tkinter as tk\nroot = tk.Tk()\nc = tk.Canvas(root)\nc.pack()\ndef save():\n    c.save("a.png")\ntk.Button(root, command=save).pack()\n';fs.writeFileSync(f,old);
 let r=await pc.execute('edit_pc_file',{path:f,old_text:'root = tk.Tk()',new_text:'root = tk.Tk()\nroot.title("x")'},opts());assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.note,undefined);
 const g=P('art2.pyw');fs.writeFileSync(g,old.replace('c.save("a.png")','pass'));r=await pc.execute('edit_pc_file',{path:g,old_text:'    pass',new_text:'    c.save("a.png")'},opts());assert.equal(r.ok,true);assert.match(r.note,/may not work:\nline 6: c is a Canvas[^\n]*\n    (?:from PIL import ImageGrab|def save_picture\(c, path\):)\n[\s\S]*\nFix it only if your change caused it/)});
test('inside try',async()=>{const T='import os\ndef go(n):\n    try:\n        return ';
 // The program only shows the error: it can never work.
 for(const h of ['except Exception as e:\n        print(e)','except Exception:\n        print("no")','except ValueError:\n        pass','except (ValueError, OSError):\n        return 1','finally:\n        n = 1'])await wrong(T+'nmae\n    '+h+'\ngo(1)\n',/line 4: "nmae" is not defined here\./);
 await wrong('import tkinter as tk\nfrom tkinter import messagebox\nroot = tk.Tk()\nc = tk.Canvas(root)\ndef save(f):\n    try:\n        rgb = lambda n: tuple(v // 256 for v in d.winfo_rgb(n)) if n else None\n        print(rgb(c["bg"]))\n    except Exception as e:\n        messagebox.showerror("Error", f"Failed: {e}")\nsave(1)\n',/line 7: "d" is not defined here\./);
 await wrong('import math\ntry:\n    print(math.square(3))\nexcept Exception as e:\n    print("Error:", e)\n',/line 3: math has no "square"\./);
 // It has another plan.
 for(const h of ['except NameError:\n        return 1','except Exception:\n        return 1','except:\n        pass'])await right(T+'raw_input(n)\n    '+h+'\ngo(1)\n');
 await right('import os\ntry:\n    admin = os.getuid() == 0\nexcept Exception:\n    admin = False\nprint(admin)\n');await right('import os\ntry:\n    admin = os.getuid() == 0\nexcept AttributeError as e:\n    print(e)\n    admin = False\nprint(admin)\n');
 await right('try:\n    import notthere_x\nexcept ImportError as e:\n    print(e)\n    notthere_x = None\nprint(notthere_x)\n')});
test('values that Tk does not take',async()=>{const C='import tkinter as tk\nfrom tkinter import ttk\nroot = tk.Tk()\nc = tk.Canvas(root)\nc.pack()\n';
 await wrong(C+'c.create_line(0, 0, 9, 9, fill="red", cap=tk.NONE)\n',/line 6: c\.create_line\(\): cap="none" does not work: bad cap ?style "none": must be butt, projecting, or round\./);
 await wrong(C+'tk.Label(root, text="x", bg="lightred").pack()\n',/line 6: tk\.Label(?:\(\))?: bg="lightred" does not work: unknown color name "lightred"\. Write it as "#rrggbb"\./);
 await wrong(C+'c.create_oval(0, 0, 9, 9, fill="transparent", outline="black")\n',/line 6: c\.create_oval\(\): fill="transparent" does not work: unknown color name "transparent"\. Use "" for no colour\./);
 await wrong(C+'tk.Label(root, text="x", bg="transparent").pack()\n',/line 6: tk\.Label(?:\(\))?: bg="transparent" does not work: unknown color name "transparent"\. Leave it out\./);
 await right(C+'c.create_oval(0, 0, 9, 9, fill="", outline="black")\n');
 await wrong(C+'tk.Button(root, text="x", cursor="pointer").pack()\n',/line 6: tk\.Button(?:\(\))?: cursor="pointer" does not work: bad cursor spec "pointer"\. Use "hand2"\./);
 await wrong(C+'b = tk.Button(root, text="x")\nb.pack(side="centre")\n',/line 7: b\.pack\(\): side="centre" does not work: bad side "centre"/);
 await wrong(C+'b = tk.Button(root, text="x")\nb["relief"] = "round"\n',/line 7: b: relief="round" does not work: bad relief "round"/);
 await right(C+'c.create_line(0, 0, 9, 9, fill="PeachPuff2", cap=tk.ROUND, joinstyle="miter", arrow="last")\nl = tk.Label(root, text="x", bg="alice blue", fg="#abc", font=("Segoe UI", 12, "bold"), relief=tk.SUNKEN, anchor="w", cursor="hand2")\nl.pack(side="left", fill="both", anchor="center")\nl["bg"] = "SystemButtonFace"\nttk.Label(root, text="y", anchor="center").pack()\nstate = "normal"\ntk.Button(root, text="x", state=state).pack()\ntk.Entry(root, state="readonly").pack()\n')});
test('options that exist',async()=>{for(const t of [
 W+'v = tk.StringVar(value="a")\ntk.Entry(root, text=v).pack()\ntk.Button(root, textvar=v, backg="red", class_="X", name="n").pack(in_=root, side="left")\ntk.Scale(root, from_=0, to=9, orient="horizontal").pack()\n',
 W+'from tkinter.scrolledtext import ScrolledText\ns = ScrolledText(root, wrap="word", undo=True, font=("Arial", 9))\ns.pack()\ns.config(state="disabled")\ns.tag_config("a", foreground="red", spacing1=3)\n',
 W+'ttk.Style().configure("A.TButton", anything=1, bg="red")\nt = ttk.Treeview(root, columns=("a",), show="headings", height=4)\nt.heading("a", text="A", command=lambda: None)\nt.column("a", width=9, stretch=True)\ni = t.insert("", "end", values=(1,), tags=("x",))\nt.tag_configure("x", background="red")\nt.item(i, values=(2,))\nn = ttk.Notebook(root)\nn.add(ttk.Frame(n), text="T", sticky="nsew")\n',
 W+'m = tk.Menu(root, tearoff=0)\nm.add_command(label="A", accelerator="Ctrl+A", command=root.destroy)\nm.add_cascade(label="B", menu=m)\nm.entryconfig(0, state="disabled")\nroot.config(menu=m, bg="red")\nroot.columnconfigure(0, weight=1, minsize=5)\nl = tk.Listbox(root)\nl.insert(0, "a")\nl.itemconfig(0, fg="red")\n',
 W+'c = tk.Canvas(root, width=5, height=5, bg="white", scrollregion=(0, 0, 1, 1))\nc.create_text(1, 1, text="a", angle=45, font=("Arial", 9), anchor="nw", tags="t")\nc.create_line(0, 0, 1, 1, fill="red", capstyle="round", smooth=True)\nc.itemconfigure("t", text="b", state="hidden")\nc.create_window(0, 0, window=tk.Frame(c), anchor="nw")\nw = tk.Toplevel(root)\nw.config(padx=5)\n',
 W+'l = tk.Label(root)\ntry:\n    l.config(nothing=1)\nexcept tk.TclError:\n    pass\nopts = {"bg": "red"}\nl.config(**opts)\n',
 W+'class Round(tk.Canvas):\n    def __init__(self, parent, radius=5, **kw):\n        super().__init__(parent, **kw)\nRound(root, radius=9).pack()\nclass Box:\n    def grid(self, side): pass\n    def config(self, colour): pass\nb = Box()\nb.grid(side=1)\nb.config(colour=2)\n',
 W+'img = tk.PhotoImage(width=5, height=5)\nl = tk.Label(root, image=img)\nl.image = img\nl.pack()\nb = tk.Button(root)\nb = ttk.Button(root)\nb.config(text="x", style="A.TButton")\n',
 'from unittest.mock import sentinel, ANY\nprint(sentinel.a, ANY)\n'])await right(t)});
// ---- How Dory hears about it
const small='import tkinter as tk\nroot = tk.Tk()\ne = tk.Entry(root)\ndef add():\n    pass\ne.bind("<Return>", add)\nroot.mainloop()\n';
const spawner=(exe,argv)=>{const c=new EventEmitter();c.pid=4242;c.unref=()=>{};setTimeout(()=>c.emit('spawn'),5);return c};
test('the text says what to do and shows the line',async()=>{const r=await wrong(small,/^Saved\. Python can read the program, but something in it cannot work:\nline 6: when <Return> happens, add is given the event/,/Fix it with edit_pc_file before you open the program\.$/);assert.match(r.lines_near_error,/6: e\.bind/)});
test('Dory\'s program is opened all the same, and Dory hears about it',async()=>{const f=P('small.pyw');await pc.execute('write_pc_file',{path:f,content:small},opts());
 const r=await pc.execute('launch_app',{path:f},opts({spawner,settleMs:20,dataDir:P('data')}));assert.equal(r.ok,true);assert.match(r.mistake,/It is open, but something in it cannot work yet:\nline 6: /);
 fs.writeFileSync(f,'import tkinter as tk\nroot = tk.Tk(\n');const b=await pc.execute('launch_app',{path:f},opts({spawner:()=>{throw Error('must not start')},settleMs:20,dataDir:P('data')}));assert.equal(b.ok,false);assert.match(b.error,/Not started, because the program has a mistake\. SyntaxError on line 2: '\(' was never closed/)});
test('the user\'s program is opened without a word about it',async()=>{const f=P('theirs.pyw');fs.writeFileSync(f,small);const r=await pc.execute('launch_app',{path:f},opts({spawner,settleMs:20,dataDir:P('data')}));assert.equal(r.ok,true);assert.equal(r.mistake,undefined)});
test('old mistakes in the user\'s program are not blamed on a change',async()=>{const f=P('mine.pyw');fs.writeFileSync(f,small);let r=await pc.execute('edit_pc_file',{path:f,old_text:'root = tk.Tk()',new_text:'root = tk.Tk()\nroot.title("x")'},opts());assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.note,undefined);
 const g=P('mine2.pyw');fs.writeFileSync(g,small);r=await pc.execute('edit_pc_file',{path:g,old_text:'root.mainloop()',new_text:'tk.Button(root, command=nothere).pack()\nroot.mainloop()'},opts());assert.equal(r.ok,true,JSON.stringify(r));assert.match(r.note,/may not work:\nline 7: "nothere" is not defined here\.\nFix it only if your change caused it/);assert.doesNotMatch(r.note,/given the event/)});
test('a program that arrives in parts',async()=>{const f=P('parts.pyw');let r=await pc.execute('write_pc_file',{path:f,content:'import tkinter as tk\nroot = tk.Tk()\ntk.Button(root, command=lambda: go()).pack()\n'},opts({unfinished:true}));assert.equal(r.ok,true);assert.equal(r.error,undefined);
 r=await pc.execute('write_pc_file',{path:f,append:true,content:'def other():\n    pass\n'},opts());assert.equal(r.ok,true);assert.match(r.note,/Not complete yet:\nline 3: "go" is not defined here\.[\s\S]*fine if more parts follow/);r=await pc.execute('write_pc_file',{path:f,append:true,content:'def go():\n    pass\nroot.mainloop()\n'},opts());assert.equal(r.ok,true);assert.equal(r.note,undefined)});
test('parts of the same program and packages',async()=>{await wrong('import zz_helper\nzz_helper.go()\n',/line 1: there is no module "zz_helper" on this PC\. If it is a part of this program, write zz_helper\.py into the same folder\./);fs.writeFileSync(P('zz_near.py'),'def go():\n    pass\n');await right('import zz_near\nzz_near.go()\n');
 await right('import sys\nsys.path.insert(0, "src")\nfrom zz_cart import Cart\nprint(Cart())\n');await wrong('import zz_x\nfrom zz_y.sub import thing\n',/"zz_x"/,/"zz_y"/);await right('try:\n    import zz_z\nexcept ImportError:\n    zz_z = None\n')});
test('a file in the old Windows encoding that says so is read as Python reads it',async()=>{const f=P('old.py');fs.writeFileSync(f,Buffer.from('# -*- coding: cp1252 -*-\nprint("\xa35")\n','latin1'));const r=await pc.execute('launch_app',{path:f},opts({spawner,settleMs:20,dataDir:P('data')}));assert.equal(r.ok,true,JSON.stringify(r))});
test('no Python, a slow check or a broken check say nothing about the file',async()=>{for(const e of [{code:'ENOENT'},{killed:true,signal:'SIGTERM'},{code:1},{code:4}]){const r=await save('import tkinter\n',{execFileFn:(exe,a,o,cb)=>{setImmediate(()=>cb(Object.assign(Error('x'),e),'','Traceback ... ImportError: no'));return new EventEmitter()}});assert.equal(r.ok,true,JSON.stringify(e))}});
done().finally(()=>setTimeout(()=>fs.rmSync(dir,{recursive:true,force:true}),300));
