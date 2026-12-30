# Reads a Python program without running it and names what cannot work in it: a missing module, ttk.Listbox, a button
# whose function takes the wrong number of values, a forgotten "nonlocal". Usage: python-check.py <program> [desktop]
# desktop: the folder that Windows shows as the desktop, given only when ~/Desktop does not exist.
# Ends with 3 when Python cannot read the program at all, with 4 when it starts but something in it cannot work.
import ast, builtins, difflib, importlib, importlib.machinery, importlib.util, os, pkgutil, re, shutil, site, symtable, sys, traceback
path = sys.argv[1]
try:
    with open(path, "rb") as f: source = f.read()
    tree = ast.parse(source, filename=path)
    compile(source, path, "exec", dont_inherit=True) # nonlocal in the wrong place, return outside a function
except (SyntaxError, ValueError) as e:
    sys.stderr.write("".join(traceback.format_exception_only(e)).strip())
    sys.exit(3)
# The folder of the program stays out of sys.path: a pwd.py in it would be run by the check itself.
folder = os.path.dirname(os.path.abspath(path))
try: site.addsitedir(site.getusersitepackages())
except Exception: pass
# Modules may come from somewhere else.
elsewhere = "sys.path" in ast.unparse(tree) or any(os.path.isdir(os.path.join(folder, n)) for n in (".venv", "venv", "env"))
STANDARD = set(sys.stdlib_module_names) - {"antigravity", "this", "idlelib", "turtledemo", "test", "lib2to3", "__main__", "ensurepip", "venv"}
found, modules, names = [], {}, {}
def report(node, text): found.append((node.lineno, text))
def load(name):
    if name.split(".")[0] not in STANDARD or name.endswith("__main__"): return None
    if name not in modules:
        try: modules[name] = importlib.import_module(name)
        except Exception: modules[name] = None
    return modules[name]
PACKAGES = {"PIL": "pillow", "cv2": "opencv-python", "bs4": "beautifulsoup4", "yaml": "pyyaml", "sklearn": "scikit-learn", "dotenv": "python-dotenv", "win32api": "pywin32", "win32gui": "pywin32", "win32con": "pywin32", "win32com": "pywin32"}
def absent(name):
    name = name.split(".")[0]
    return 'there is no module "' + name + '" on this PC. If it is a part of this program, write ' + name + ".py into the same folder. If it is a package, install it first: python -m pip install " + PACKAGES.get(name, name) + ". Or use only modules that come with Python."
def missing(name):
    top = name.split(".")[0]
    try: return not elsewhere and importlib.util.find_spec(top) is None and importlib.machinery.PathFinder.find_spec(top, [folder]) is None
    except Exception: return False
def home_of(package, name):
    # Which part of a package has it: askcolor is not in tkinter itself but in tkinter.colorchooser.
    m = load(package)
    if name[:1] == "_" or not hasattr(m, "__path__"): return None
    for part in sorted(p.name for p in pkgutil.iter_modules(m.__path__)):
        if part not in ("tix", "test", "tests", "dnd") and part[0] != "_" and hasattr(load(package + "." + part), name): return part
    return None
def where_it_is(package, name):
    if name in ("Listbox", "Text", "Canvas", "Menu", "Toplevel", "Tk"): return ""
    part = home_of(package, name)
    return " It is in " + package + "." + part + ". Add this line first: from " + package + " import " + part + " and then use " + part + "." + name if part else ""
guarded, imported = set(), {(a.asname or a.name).split(".")[0] for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom)) for a in n.names}
def spare(*parts):
    for part in parts:
        for inner in ast.walk(part): guarded.add(id(inner))
def about_system(n): return isinstance(n, ast.Attribute) and n.attr in ("platform", "name", "system", "machine", "version_info", "uname") and isinstance(n.value, ast.Name) and n.value.id in ("sys", "os", "platform")
def depends(n):
    # Asks for the system, the version of Python, or whether a module has something.
    return about_system(n) or getattr(n, "id", getattr(n, "attr", "")) == "TYPE_CHECKING" or isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in ("hasattr", "getattr") and bool(n.args) and isinstance(n.args[0], ast.Name) and n.args[0].id in imported
def fallback(node):
    # What a program tries may fail here, if it then does something else instead. Only showing the error is no such plan.
    for h in node.handlers:
        caught = ast.unparse(h.type) if h.type is not None else "Exception"
        if re.search("ImportError|ModuleNotFound|AttributeError|NameError|TclError", caught): return True
        inside = [x for b in h.body for x in ast.walk(b)]
        shows = any(isinstance(x, ast.Name) and x.id == h.name for x in inside) or any(isinstance(x, ast.Call) and re.search("show(error|warning|info)|print|log|(exception|error|warning|critical)$", ast.unparse(x.func)) for x in inside)
        if re.search("(?<![A-Za-z])(Base)?Exception", caught) and not shows: return True
    return False
for node in ast.walk(tree):
    if isinstance(node, ast.Try):
        if fallback(node): spare(*node.body)
        for h in node.handlers:
            if h.type is not None and re.search("ImportError|ModuleNotFound|AttributeError|NameError", ast.unparse(h.type)): spare(h)
        spare(*[n for n in ast.walk(node) if isinstance(n, (ast.Import, ast.ImportFrom))])
    # Code for another system never runs here.
    elif isinstance(node, (ast.If, ast.IfExp)) and any(depends(n) for n in ast.walk(node.test)): spare(node)
    elif isinstance(node, ast.BoolOp) and any(depends(n) for n in ast.walk(node)): spare(node)
    elif isinstance(node, ast.With) and any("suppress" in ast.unparse(i.context_expr) for i in node.items): spare(node)
# What these modules have differs from system to system. A program that asks for the system knows about that.
differs = {"os", "signal", "socket", "select", "time"} if any(about_system(n) for n in ast.walk(tree)) else set()
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for a in node.names:
            if missing(a.name):
                if id(node) not in guarded: report(node, absent(a.name))
                continue
            m = load(a.name)
            if m is not None: names[a.asname or a.name.split(".")[0]] = (a.name if a.asname else a.name.split(".")[0])
    elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
        if missing(node.module):
            if id(node) not in guarded: report(node, absent(node.module))
            continue
        m = load(node.module)
        if m is None: continue
        for a in node.names:
            if a.name == "*" or hasattr(m, a.name) and type(getattr(m, a.name)).__name__ != "module": continue
            if load(node.module + "." + a.name) is not None or type(getattr(m, a.name, None)).__name__ == "module": names[a.asname or a.name] = node.module + "." + a.name if modules.get(node.module + "." + a.name) else getattr(m, a.name).__name__
            elif id(node) not in guarded: report(node, node.module + ' has no "' + a.name + '".' + where_it_is(node.module, a.name))
# A name that is also used for something else says nothing about the module.
other = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load)} | {n.arg for n in ast.walk(tree) if isinstance(n, ast.arg)} | {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef))}
def resolve(node):
    if isinstance(node, ast.Name): return load(names[node.id]) if node.id in names and node.id not in other else None
    if isinstance(node, ast.Attribute):
        m = resolve(node.value)
        value = getattr(m, node.attr, None) if m is not None else None
        return value if type(value).__name__ == "module" else None
asked = {id(n.args[0]) for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in ("hasattr", "getattr") and n.args}
tk = next((k for k, v in names.items() if v == "tkinter"), None)
tk_used = any(isinstance(n, (ast.Import, ast.ImportFrom)) and ("tkinter" in (getattr(n, "module", None) or "") or any("tkinter" in a.name for a in n.names)) for n in ast.walk(tree))
set_here = {(ast.unparse(n.value), n.attr) for n in ast.walk(tree) if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)}
for node in ast.walk(tree):
    if not isinstance(node, ast.Attribute) or not isinstance(node.ctx, ast.Load) or id(node) in guarded or id(node) in asked: continue
    m = resolve(node.value)
    # These are only there after an error, at the prompt or in a packed program.
    if m is sys and node.attr in ("last_exc", "last_type", "last_value", "last_traceback", "ps1", "ps2", "frozen", "_MEIPASS"): continue
    if m is None or m.__name__ in differs or hasattr(m, node.attr) or hasattr(m, "__getattr__") or (ast.unparse(node.value), node.attr) in set_here: continue
    text = ast.unparse(node.value) + ' has no "' + node.attr + '".'
    if m.__name__ == "tkinter.ttk" and hasattr(sys.modules.get("tkinter"), node.attr): text += " It is in tkinter itself: use " + (tk + "." if tk else "tkinter.") + node.attr + "."
    elif importlib.util.find_spec(m.__name__) and hasattr(m, "__path__") and importlib.util.find_spec(m.__name__ + "." + node.attr): text += " Add this line first: from " + m.__name__ + " import " + node.attr
    else:
        near = difflib.get_close_matches(node.attr, dir(m), 1, 0.75)
        text += where_it_is(m.__name__, node.attr) or (' Use askcolor(title="..."). It gives back ((red, green, blue), "#rrggbb").' if m.__name__ == "tkinter.colorchooser" else "") or (" Did you mean " + near[0] + "?" if near else "")
    report(node, text)
# ---- Mistakes that only show when somebody clicks: a program with them starts, and then nothing happens.
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
star, known = False, set(dir(builtins)) | {"__file__", "__annotations__", "__class__", "__module__", "__qualname__", "__path__", "__dict__"}
for node in ast.walk(tree):
    if isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names):
        m = load(node.module) if node.module and not node.level else None
        if m is None: star = True
        else: known |= set(getattr(m, "__all__", None) or [n for n in dir(m) if n[0] != "_"])
loads = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)]
hints = {id(i) for n in ast.walk(tree) for h in (getattr(n, "annotation", None), getattr(n, "returns", None)) if isinstance(h, ast.AST) for i in ast.walk(h)}

# Names that nothing in the program sets.
if not star and not {n.id for n in loads} & {"exec", "eval", "globals", "locals", "vars"}:
    tables, top = [], symtable.symtable(source, path, "exec")
    def collect(table, inside):
        tables.append((table, inside))
        for child in table.get_children(): collect(child, table.get_name() if table.get_type() == "function" else inside)
    collect(top, "")
    known |= {s.get_name() for s in top.get_symbols() if s.is_assigned() or s.is_imported() or s.is_namespace()}
    known |= {s.get_name() for t, _ in tables for s in t.get_symbols() if s.is_declared_global() and (s.is_assigned() or s.is_imported() or s.is_namespace())}
    for table, _ in tables:
        for s in table.get_symbols():
            name = s.get_name()
            if name in known or not s.is_referenced() or not (table is top or s.is_global() and not s.is_local()): continue
            node = next((n for n in loads if n.id == name and n.lineno >= table.get_lineno() and id(n) not in guarded and id(n) not in hints), None)
            if node is None: continue
            homes = sorted({t.get_name() for t, _ in tables if t.get_type() == "function" and t.get_name().isidentifier() and any(o.get_name() == name and o.is_local() and (o.is_assigned() or o.is_namespace()) for o in t.get_symbols())})
            text = '"' + name + '" is not defined here.'
            if homes: text += " It only exists inside " + homes[0] + "(): pass it on, or make it global there."
            elif name in ("ttk", "messagebox", "filedialog", "simpledialog", "colorchooser", "scrolledtext", "font"): text += " Add this line first: from tkinter import " + name
            elif name in STANDARD: text += " Add this line first: import " + name
            elif tk_used and hasattr(load("tkinter"), name): text += " It is in tkinter: use " + (tk or "tkinter") + "." + name if tk else " Add this line first: from tkinter import " + name
            elif tk_used and where_it_is("tkinter", name): text += where_it_is("tkinter", name)
            else:
                near = difflib.get_close_matches(name, [k for k in known if k[0] != "_"], 1, 0.8)
                if near: text += " Did you mean " + near[0] + "?"
            report(node, text)

# self.something that nothing sets.
classes = [n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)]
stored = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)}
stored |= {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value.isidentifier()}
for c in classes:
    for n in ast.walk(c):
        if isinstance(n, FUNCTIONS + (ast.ClassDef,)): stored.add(n.name)
        elif isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load): stored.add(n.id)
        elif isinstance(n, ast.alias): stored.add((n.asname or n.name).split(".")[0])
origin = {(a.asname or a.name): (n.module, a.name) for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module and not n.level for a in n.names}
stars = [load(n.module) for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module and not n.level and any(a.name == "*" for a in n.names)]
parts_known = {}
def base_class(node, depth=0):
    # The attributes of a base class, or None if they are not known.
    if depth > 8: return None
    value = None
    if isinstance(node, ast.Name):
        same = [c for c in classes if c.name == node.id]
        if same: return members(same[0], depth + 1) if len(same) == 1 else None
        if node.id in origin: value = getattr(load(origin[node.id][0]), origin[node.id][1], None)
        else: value = next((getattr(m, node.id) for m in reversed(stars) if m is not None and hasattr(m, node.id)), None) or getattr(builtins, node.id, None)
    elif isinstance(node, ast.Attribute):
        m = resolve(node.value)
        value = getattr(m, node.attr, None) if m is not None else None
    return parts_of(value)
def parts_of(value):
    if not isinstance(value, type) or hasattr(value, "__getattr__") and value.__module__ != "tkinter" or type(value) is not type: return None
    if value in parts_known: return parts_known[value]
    out = parts_known[value] = set(dir(value))
    if value.__module__ == "tkinter" and value.__name__ == "Tk": out |= set(dir(sys.modules["_tkinter"].TkappType))
    for k in value.__mro__:
        file = getattr(sys.modules.get(k.__module__), "__file__", None)
        if file and file.endswith(".py"):
            try:
                with open(file, "r", encoding="utf-8") as f: out |= set(re.findall(r"\.(\w+)\s*(?:=|,|:|\))", f.read()))
            except (OSError, ValueError): parts_known[value] = None; return None
    return out
def members(c, depth=0):
    if c.keywords or any(isinstance(n, FUNCTIONS) and n.name in ("__getattr__", "__getattribute__") for n in c.body): return None
    out = set(dir(object))
    for b in c.bases:
        more = base_class(b, depth)
        if more is None: return None
        out |= more
    return out
def plain(f): return not f.decorator_list
free_names = {f.name for f in ast.walk(tree) if isinstance(f, FUNCTIONS)}
dynamic = any(isinstance(n, ast.Attribute) and n.attr == "__dict__" for n in ast.walk(tree)) or any(n.id in ("setattr", "vars") for n in loads)
made = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
for c in classes:
    # A class that others build on may use what those bring along, and so may one that is never used here.
    base = None if dynamic or c.name not in made or any(isinstance(b, ast.Name) and b.id == c.name for k in classes for b in k.bases) else members(c)
    if base is None: continue
    for f in c.body:
        if not isinstance(f, FUNCTIONS) or not plain(f) or not f.args.args or any(isinstance(n, ast.ClassDef) for n in ast.walk(f)): continue
        me = f.args.args[0].arg
        for n in ast.walk(f):
            if isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Load) and isinstance(n.value, ast.Name) and n.value.id == me and n.attr not in base and n.attr not in stored and n.attr[0] + n.attr[-1] != "__" and id(n) not in guarded:
                near = difflib.get_close_matches(n.attr, stored, 1, 0.75)
                report(n, me + "." + n.attr + " does not exist: nothing in this program sets it." + (" Did you mean " + me + "." + near[0] + "?" if near else ""))

# What a name stands for, when every line of the program gives it a part of tkinter: canvas = tk.Canvas(...)
def tk_class(call):
    if not isinstance(call, ast.Call): return None
    f, value = call.func, None
    if isinstance(f, ast.Attribute):
        m = resolve(f.value)
        value = getattr(m, f.attr, None) if m is not None else None
    elif isinstance(f, ast.Name) and f.id not in other:
        if f.id in origin: value = getattr(load(origin[f.id][0]), origin[f.id][1], None)
        else: value = next((getattr(m, f.id) for m in reversed(stars) if m is not None and hasattr(m, f.id)), None)
    return value if isinstance(value, type) and value.__module__.split(".")[0] == "tkinter" else None
def key_of(node): return node.id if isinstance(node, ast.Name) else "." + node.attr
bound, simple, fronts = {}, set(), {}
def bind(key, value): bound.setdefault(key, []).append(value)
for n in ast.walk(tree):
    pairs = [(t, n.value) for t in n.targets] if isinstance(n, ast.Assign) else [(n.target, n.value)] if isinstance(n, ast.AnnAssign) and n.value is not None else []
    for t, value in pairs:
        if isinstance(t, (ast.Name, ast.Attribute)): simple.add(id(t)); bind(key_of(t), value)
for n in ast.walk(tree):
    if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load): fronts.setdefault(n.attr, set()).add(ast.unparse(n.value))
    if isinstance(n, (ast.Name, ast.Attribute)) and not isinstance(n.ctx, ast.Load) and id(n) not in simple: bind(key_of(n), None)
    elif isinstance(n, ast.arg): bind(n.arg, None)
    elif isinstance(n, FUNCTIONS + (ast.ClassDef,)): bind(n.name, None); bind("." + n.name, None)
    elif isinstance(n, ast.alias): bind((n.asname or n.name).split(".")[0], None)
    elif isinstance(n, ast.ExceptHandler) and n.name: bind(n.name, None)
def is_part(node): return isinstance(node, ast.Name) or isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and fronts.get(node.attr) == {node.value.id}
def kinds(node):
    values = [v for v in bound.get(key_of(node), []) if not (isinstance(v, ast.Constant) and v.value is None)] if is_part(node) else []
    out = [tk_class(v) for v in values]
    return out if out and all(out) else []
# Saving what is on a canvas. A small model needs lines that it can take over as they are.
above = {id(c): n for n in ast.walk(tree) for c in ast.iter_child_nodes(n)}
def one_window():
    # Pillow 11.2 and newer can copy a single window, and a canvas is one.
    try: return bool(re.search(r"def grab\([^)]*\bwindow\b", open(os.path.join(os.path.dirname(importlib.util.find_spec("PIL").origin), "ImageGrab.py"), encoding="utf-8").read()))
    except Exception: return False
ONE = '''from PIL import ImageGrab
ImageGrab.grab(window=CANVAS.winfo_id()).save(PATH)'''
# A function of its own, so that no name in it can clash with the program.
PLAIN = '''def save_picture(c, path):
    w, h = c.winfo_width(), c.winfo_height()
    img = TK.PhotoImage(width=w, height=h)
    img.put("#%02x%02x%02x" % tuple(v // 256 for v in c.winfo_rgb(c["bg"])), to=(0, 0, w, h))
    for i in c.find_all():
        if c.type(i) != "line": continue
        at, color, r = c.coords(i), c.itemcget(i, "fill"), round(float(c.itemcget(i, "width"))) // 2
        for x0, y0, x1, y1 in zip(at[::2], at[1::2], at[2::2], at[3::2]):
            n = round(max(abs(x1 - x0), abs(y1 - y0), 1))
            for k in range(n + 1):
                x, y = round(x0 + (x1 - x0) * k / n), round(y0 + (y1 - y0) * k / n)
                if 0 <= x < w and 0 <= y < h: img.put(color, to=(max(0, x - r), max(0, y - r), min(w, x + r + 1), min(h, y + r + 1)))
    img.write(path, format="png")
save_picture(CANVAS, PATH)'''
def saved_to(call):
    given = [k.value for k in call.keywords if k.arg in ("file", "filename", "path", "fp")] + call.args[:1] if isinstance(call, ast.Call) else []
    text = ast.unparse(given[0]) if given else "path"
    return "path" if re.search("[.]e?ps.$", text) else text
given_once = []
def picture(node, canvas, path="path"):
    if given_once: return " Save the picture in the same way here."
    given_once.append(True)
    at = node
    while at is not None and not isinstance(at, ast.stmt): at = above.get(id(at))
    one = one_window()
    text = (ONE if one else PLAIN).replace("CANVAS", canvas).replace("PATH", path).replace("TK.", tk + "." if tk else "")
    return (" Write these two lines there instead. They save exactly what the canvas shows:\n" if one else " Write these lines there instead. They copy the drawing into a picture:\n") + "\n".join(" " * (at.col_offset if at else 0) + line for line in text.split("\n"))
canvases = [ast.unparse(n.targets[0]) for n in ast.walk(tree) if isinstance(n, ast.Assign) and getattr(tk_class(n.value), "__name__", "") == "Canvas"]
def stays_empty(owner):
    # Is this a new picture that nothing is ever drawn into?
    def harmless(r):
        up = above.get(id(r))
        return isinstance(up, ast.Attribute) and up.attr in ("write", "save", "export", "width", "height", "blank") or isinstance(up, ast.keyword) and up.arg == "image" or isinstance(up, ast.Assign) and up.value is r and isinstance(up.targets[0], ast.Attribute)
    makers = [v for v in bound[key_of(owner)] if isinstance(v, ast.Call)]
    return not any(v.args or {k.arg for k in v.keywords} & {"file", "data", None} for v in makers) and all(harmless(n) for n in ast.walk(tree) if isinstance(n, (ast.Name, ast.Attribute)) and isinstance(n.ctx, ast.Load) and key_of(n) == key_of(owner))
def advice(shown, kind, attr, node):
    a, name = attr.lower().replace("_", ""), kind.__name__
    if name == "Canvas" and re.search("bitmap|image|png|string|save|export|write|pixel|grab|photo|shot|bytes|raster", a): return picture(node, shown, saved_to(above.get(id(node))))
    if name == "PhotoImage" and re.search("save|export|tofile", a):
        if canvases and stays_empty(node.value): return " Nothing is drawn into it either." + picture(node, canvases[0], saved_to(above.get(id(node))))
        return " Use " + shown + '.write(path, format="png").'
    if re.fullmatch("(clear|empty|reset|remove|delete)(all|text|items)?", a):
        if name in ("Entry", "Combobox", "Spinbox", "Listbox"): return " Use " + shown + '.delete(0, "end").'
        if name in ("Text", "ScrolledText"): return " Use " + shown + '.delete("1.0", "end").'
        if name == "Canvas": return " Use " + shown + '.delete("all").'
    if a in ("set", "settext", "setvalue", "text", "setlabel", "update_text"):
        if name in ("Entry", "Spinbox"): return " Use " + shown + '.delete(0, "end") and then ' + shown + ".insert(0, value)."
        if name in ("Text", "ScrolledText"): return " Use " + shown + '.delete("1.0", "end") and then ' + shown + '.insert("1.0", value).'
        if name in ("Label", "Button", "Checkbutton", "Radiobutton", "LabelFrame"): return " Use " + shown + ".config(text=value)."
    if a in ("gettext", "getvalue", "value", "text") and name in ("Text", "ScrolledText"): return " Use " + shown + '.get("1.0", "end-1c").'
    if a in ("gettext", "get", "text") and name in ("Label", "Button"): return " Use " + shown + '.cget("text").'
    if a in ("add", "additem", "append", "push") and name == "Listbox": return " Use " + shown + '.insert("end", value).'
    near = difflib.get_close_matches(attr, [x for x in dir(kind) if x[0] != "_"], 1, 0.75)
    return " Did you mean " + shown + "." + near[0] + "?" if near else ""
put = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)}
for n in ast.walk(tree):
    if isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Load) and n.attr not in put and id(n) not in guarded and id(n.value) not in asked and not dynamic:
        which = kinds(n.value) or ([tk_class(n.value)] if tk_class(n.value) else [])
        if which and all(parts_of(k) is not None and n.attr not in parts_of(k) for k in which):
            shown = ast.unparse(n.value) if is_part(n.value) else which[0].__name__.lower()
            report(n, shown + " is a " + which[0].__name__ + ', and that has no "' + n.attr + '".' + advice(shown, which[0], n.attr, n))
# Values such as capstyle="none" or bg="lightred". The usual ones are known here. For all others the real Tk is asked:
# its window is never shown, and what it says is exact.
USUAL = {k: set(v.split()) for k, v in {"relief": "flat groove raised ridge solid sunken", "anchor": "n ne e se s sw w nw center", "justify": "left right center", "state": "normal disabled", "orient": "horizontal vertical", "wrap": "word char none",
    "side": "top bottom left right", "capstyle": "butt round projecting", "joinstyle": "round bevel miter", "arrow": "none first last both", "compound": "left right top bottom center none", "default": "normal active disabled", "overrelief": "flat groove raised ridge solid sunken",
    "cursor": "arrow hand1 hand2 cross crosshair xterm watch fleur pencil plus tcross target sb_h_double_arrow sb_v_double_arrow", "activestyle": "none underline dotbox", "labelanchor": "nw n ne en e es se s sw ws w wn", "validate": "none focus focusin focusout key all", "sticky": "n s e w ns ew we nsew news nswe nw ne sw se", "bordermode": "inside outside", "style": "pieslice chord arc"}.items()}
PAINT = set("bg background fg foreground activebackground activeforeground disabledforeground disabledbackground highlightbackground highlightcolor insertbackground selectbackground selectforeground selectcolor troughcolor readonlybackground buttonbackground outline fill activefill activeoutline".split())
COLORS = set("black white red green blue yellow orange purple pink brown gray grey cyan magenta navy teal lightgray lightgrey darkgray darkgrey lightblue lightgreen lightyellow darkblue darkgreen darkred skyblue steelblue gold tomato salmon coral violet indigo beige ivory khaki maroon olive lime silver whitesmoke".split())
def constant(node):
    # The text behind "red" or tk.ROUND.
    value = None
    if isinstance(node, ast.Constant): value = node.value
    elif isinstance(node, ast.Attribute): value = getattr(resolve(node.value), node.attr, None)
    elif isinstance(node, ast.Name) and node.id not in other: value = getattr(load(origin[node.id][0]), origin[node.id][1], None) if node.id in origin else next((getattr(m, node.id) for m in reversed(stars) if m is not None and hasattr(m, node.id)), None)
    return value if isinstance(value, str) and value else None
asking = {}
def tk_says(name, key, value):
    # The error that Tk gives for this value, or "".
    import tkinter
    from tkinter import ttk
    try:
        if not asking:
            asking["root"] = tkinter.Tk()
            asking["root"].withdraw()
        r = asking["root"]
        if name[:3] == "tk." or name[:4] == "ttk." and name.count(".") == 1:
            w = getattr(tkinter if name[:3] == "tk." else ttk, name.partition(".")[2])(r)
            if name == "tk.Toplevel": w.withdraw()
            w.configure(**{key: value})
        elif name in ("pack", "grid", "place"): getattr(tkinter.Frame(r), name)(**{key: value})
        elif name[:7] == "create_" and name != "create_item":
            c, at = tkinter.Canvas(r), {"create_polygon": (0, 0, 9, 9, 5, 5)}.get(name, (0, 0) if name in ("create_text", "create_image", "create_bitmap", "create_window") else (0, 0, 9, 9))
            getattr(c, name)(*at, **{key: value})
        elif name == "tag": tkinter.Text(r).tag_configure("x", **{key: value})
        elif name[:4] == "add_": getattr(tkinter.Menu(r), name)(**{key: value})
        else: return ""
    except tkinter.TclError as e: return str(e)
    except Exception: pass
    return ""
def bad_value(node, tables, key, value, shown):
    short = key = key[:-1] if key[-1:] == "_" else key
    text = constant(value)
    for t in tables:
        # cap= is short for capstyle=.
        whole = [o for o in OPTIONS.get(t, ()) if o.startswith(key)]
        if key not in OPTIONS.get(t, ()) and len(whole) == 1: key = whole[0]
    if key == "font" and isinstance(value, (ast.Tuple, ast.List)) and all(isinstance(e, ast.Constant) for e in value.elts):
        if {w for e in value.elts[2:] for w in str(e.value).split()} <= {"normal", "bold", "roman", "italic", "underline", "overstrike"}: return
        text = tuple(e.value for e in value.elts)
    elif text is None: return
    elif key == "fill" and tables == ["pack"]:
        if text in ("x", "y", "both", "none"): return
    elif key in PAINT:
        if text.lower().replace(" ", "") in COLORS or re.fullmatch("#(?:[0-9a-fA-F]{3}){1,4}", text): return
    elif key not in USUAL or text in USUAL[key]: return
    says = [tk_says(t, key, text) if t else "" for t in tables]
    if not all(says): return
    clear = text in ("transparent", "none", "None", "clear")
    more = (' Use "" for no colour.' if clear and all(t[:7] == "create_" for t in tables) else " Leave it out." if clear else ' Write it as "#rrggbb".') if "color" in says[0] else ' Use "hand2".' if key == "cursor" and text in ("pointer", "hand") else ""
    report(node, shown + ": " + short + "=" + (repr(text) if isinstance(text, tuple) else '"' + text + '"') + " does not work: " + says[0].rstrip(".") + "." + more)
# Options such as ttk.Button(bg="red"): a wrong one stops the function that it is in. The lists were asked from Tk 8.6 itself.
SHARED = {"A": "background bd bg borderwidth cursor relief", "B": "activebackground activeforeground anchor bitmap compound disabledforeground fg font foreground height highlightbackground highlightcolor highlightthickness image justify padx pady state takefocus text textvariable underline width wraplength", "D": "highlightbackground highlightcolor highlightthickness insertbackground insertborderwidth insertofftime insertontime insertwidth selectbackground selectborderwidth selectforeground state takefocus width xscrollcommand", "E": "class cursor style takefocus", "G": "activedash activefill activestipple activewidth dash dashoffset disableddash disabledfill disabledstipple disabledwidth fill offset state stipple tags width", "H": "activeoutline activeoutlinestipple disabledoutline disabledoutlinestipple outline outlineoffset outlinestipple", "I": "accelerator activebackground activeforeground background bitmap columnbreak command compound font foreground hidemargin image label state underline", "J": "disabledbackground disabledforeground exportselection fg font foreground invalidcommand invcmd justify readonlybackground textvariable validate validatecommand vcmd"}
OPTIONS = {"Tk()": "|baseName className screenName sync use useTk", "add_cascade": "I|menu", "add_checkbutton": "I|indicatoron offvalue onvalue selectcolor selectimage variable", "add_command": "I|",
    "add_radiobutton": "I|indicatoron selectcolor selectimage value variable", "add_separator": "|background", "cell": "|minsize pad uniform weight", "create_arc": "GH|extent start style",
    "create_bitmap": "|activebackground activebitmap activeforeground anchor background bitmap disabledbackground disabledbitmap disabledforeground foreground state tags",
    "create_image": "|activeimage anchor disabledimage image state tags",
    "create_item": "|activebackground activebitmap activedash activefill activeforeground activeimage activeoutline activeoutlinestipple activestipple activewidth anchor angle arrow arrowshape background bitmap capstyle dash dashoffset disabledbackground disabledbitmap disableddash disabledfill disabledforeground disabledimage disabledoutline disabledoutlinestipple disabledstipple disabledwidth extent fill font foreground height image joinstyle justify offset outline outlineoffset outlinestipple smooth splinesteps start state stipple style tags text underline width window",
    "create_line": "G|arrow arrowshape capstyle joinstyle smooth splinesteps", "create_oval": "GH|", "create_polygon": "GH|joinstyle smooth splinesteps", "create_rectangle": "GH|",
    "create_text": "|activefill activestipple anchor angle disabledfill disabledstipple fill font justify offset state stipple tags text underline width", "create_window": "|anchor height state tags width window",
    "entry": "|accelerator activebackground activeforeground background bitmap columnbreak command compound font foreground hidemargin image indicatoron label menu offvalue onvalue selectcolor selectimage state underline value variable",
    "grid": "|column columnspan in ipadx ipady padx pady row rowspan sticky", "image": "|data file format gamma height palette width", "item": "|background bg fg foreground selectbackground selectforeground",
    "pack": "|after anchor before expand fill in ipadx ipady padx pady side", "place": "|anchor bordermode height in relheight relwidth relx rely width x y",
    "postscript": "|channel colormap colormode file fontmap height pageanchor pageheight pagewidth pagex pagey rotate width x y",
    "tag": "|background bgstipple borderwidth elide fgstipple font foreground justify lmargin1 lmargin2 lmargincolor offset overstrike overstrikefg relief rmargin rmargincolor selectbackground selectforeground spacing1 spacing2 spacing3 tabs tabstyle underline underlinefg wrap",
    "tk.Button": "AB|command default overrelief repeatdelay repeatinterval", "tk.Canvas": "AD|closeenough confine height offset scrollregion xscrollincrement yscrollcommand yscrollincrement",
    "tk.Checkbutton": "AB|command indicatoron offrelief offvalue onvalue overrelief selectcolor selectimage tristateimage tristatevalue variable", "tk.Entry": "ADJ|show",
    "tk.Frame": "A|class colormap container height highlightbackground highlightcolor highlightthickness padx pady takefocus visual width", "tk.Label": "AB|",
    "tk.LabelFrame": "A|class colormap container fg font foreground height highlightbackground highlightcolor highlightthickness labelanchor labelwidget padx pady takefocus text visual width",
    "tk.Listbox": "A|activestyle disabledforeground exportselection fg font foreground height highlightbackground highlightcolor highlightthickness justify listvariable selectbackground selectborderwidth selectforeground selectmode setgrid state takefocus width xscrollcommand yscrollcommand",
    "tk.Menu": "A|activebackground activeborderwidth activeforeground disabledforeground fg font foreground postcommand selectcolor takefocus tearoff tearoffcommand title type",
    "tk.Menubutton": "AB|direction indicatoron menu", "tk.Message": "A|anchor aspect fg font foreground highlightbackground highlightcolor highlightthickness justify padx pady takefocus text textvariable width",
    "tk.PanedWindow": "A|handlepad handlesize height opaqueresize orient proxybackground proxyborderwidth proxyrelief sashcursor sashpad sashrelief sashwidth showhandle width",
    "tk.Radiobutton": "AB|command indicatoron offrelief overrelief selectcolor selectimage tristateimage tristatevalue value variable",
    "tk.Scale": "A|activebackground bigincrement command digits fg font foreground from highlightbackground highlightcolor highlightthickness label length orient repeatdelay repeatinterval resolution showvalue sliderlength sliderrelief state takefocus tickinterval to troughcolor variable width",
    "tk.Scrollbar": "A|activebackground activerelief command elementborderwidth highlightbackground highlightcolor highlightthickness jump orient repeatdelay repeatinterval takefocus troughcolor width",
    "tk.Spinbox": "ADJ|activebackground buttonbackground buttoncursor buttondownrelief buttonuprelief command format from increment repeatdelay repeatinterval to values wrap",
    "tk.Text": "AD|autoseparators blockcursor endline exportselection fg font foreground height inactiveselectbackground insertunfocussed maxundo padx pady setgrid spacing1 spacing2 spacing3 startline tabs tabstyle undo wrap yscrollcommand",
    "tk.Toplevel": "A|class colormap container height highlightbackground highlightcolor highlightthickness menu padx pady screen takefocus use visual width", "tree.column": "|anchor id minwidth option stretch width",
    "tree.heading": "|anchor command image option state text", "tree.insert": "|iid image index open parent tags text values", "tree.item": "|image open option tags text values",
    "tree.tag": "|anchor background font foreground image text", "ttk.Button": "E|command compound default image padding state text textvariable underline width",
    "ttk.Checkbutton": "E|command compound image offvalue onvalue padding state text textvariable underline variable width",
    "ttk.Combobox": "E|background exportselection font foreground height invalidcommand justify postcommand show state textvariable validate validatecommand values width xscrollcommand",
    "ttk.Entry": "E|background exportselection font foreground invalidcommand justify show state textvariable validate validatecommand width xscrollcommand", "ttk.Frame": "E|borderwidth height padding relief width",
    "ttk.Label": "E|anchor background borderwidth compound font foreground image justify padding relief state text textvariable underline width wraplength",
    "ttk.LabelFrame": "E|borderwidth height labelanchor labelwidget padding relief text underline width", "ttk.Menubutton": "E|compound direction image menu padding state text textvariable underline width",
    "ttk.Notebook": "E|height padding width", "ttk.Notebook.add": "|compound image padding state sticky text underline", "ttk.PanedWindow": "E|height orient width",
    "ttk.Progressbar": "E|length maximum mode orient phase value variable", "ttk.Radiobutton": "E|command compound image padding state text textvariable underline value variable width",
    "ttk.Scale": "E|command from length orient state to value variable", "ttk.Scrollbar": "E|command orient", "ttk.Separator": "E|orient", "ttk.Sizegrip": "E|",
    "ttk.Spinbox": "E|background command exportselection font foreground format from increment invalidcommand justify show state textvariable to validate validatecommand values width wrap xscrollcommand",
    "ttk.Treeview": "E|columns displaycolumns height padding selectmode show xscrollcommand yscrollcommand", "var": "|master name value"}
OPTIONS = {k: set(v.partition("|")[2].split()).union(*[SHARED[g].split() for g in v.partition("|")[0]]) for k, v in OPTIONS.items()}
WIDGETS = {k.lower(): k for k in OPTIONS if re.match("t?tk[.][A-Z][A-Za-z]+$", k)}
def widget(kind): return "tk.Text" if kind.__name__ == "ScrolledText" else "tk.Toplevel" if kind.__name__ == "Tk" else WIDGETS.get(("ttk." if kind.__module__ == "tkinter.ttk" else "tk." if kind.__module__ == "tkinter" else "?") + kind.__name__.lower())
def fits(name, key, start=()):
    # Tk also takes the first letters of an option, if only one option begins that way.
    key = key[:-1] if key[-1:] == "_" else key
    return key in OPTIONS[name] or key in start or name not in ("Tk()", "var") and (sum(o.startswith(key) for o in OPTIONS[name]) == 1 or name + key == "imagef")
def instead(name, key, shown):
    if name in ("grid", "pack", "place"):
        if name == "pack" and key in ("row", "column", "rowspan", "columnspan", "sticky"): return " That belongs to grid(). Use only pack or only grid inside one window or frame."
        if name == "grid" and key == "weight": return " Write it for the frame around it: parent.columnconfigure(0, weight=1)."
        if name == "grid" and key in ("side", "fill", "expand", "anchor", "align", "justify"): return ' Use sticky="nsew", and parent.columnconfigure(0, weight=1) to let it grow.'
        return " It has: " + ", ".join(sorted(OPTIONS[name] - {"in"})) + "."
    twin = ("tk." if name[:4] == "ttk." else "ttk.") + name.partition(".")[2]
    if name[:4] == "ttk." and twin in OPTIONS and fits(twin, key): return " " + twin + " has it: use " + twin + " here, or leave it out."
    if key == "title" and name == "tk.Toplevel": return " Write " + shown + '.title("...") instead.'
    known = {"color": ("fg", "fill"), "colour": ("fg", "fill"), "textcolor": ("fg", "fill"), "text_color": ("fg", "fill"), "onclick": ("command",), "on_click": ("command",), "callback": ("command",), "action": ("command",), "background_color": ("bg",), "background": ("fill",), "bg": ("fill",), "bgcolor": ("bg",), "fg": ("fill",), "bordercolor": ("highlightbackground", "outline"), "border_color": ("highlightbackground", "outline"),
        "align": ("justify", "anchor"), "items": ("values",), "options": ("values",), "min": ("from",), "max": ("to", "maximum"), "size": ("font",), "fontsize": ("font",), "checked": ("variable",), "readonly": ("state",), "disabled": ("state",), "enabled": ("state",), "orientation": ("orient",), "thickness": ("width",), "stroke": ("outline", "fill"), "opacity": (), "border": ("bd",)}.get(key.lower(), ())
    use = next((o for o in known if o in OPTIONS[name]), None) or next(iter(difflib.get_close_matches(key, OPTIONS[name], 1, 0.75)), None)
    if use: return " Use " + {"from": "from_", "font": 'font=("Segoe UI", 12)', "state": 'state="' + ("readonly" if key == "readonly" and "Combo" in name else "disabled") + '"'}.get(use, use) + "."
    if name[:4] == "ttk.": return " Leave it out."
    if twin in OPTIONS and fits(twin, key): return " " + twin + " has it, or leave it out."
    if key == "text" and name == "tk.Frame": return " tk.LabelFrame has it."
    if key == "placeholder": return " Write the hint into a Label above it."
    return " Leave it out." if len(OPTIONS[name]) > 16 else " It has: " + ", ".join(sorted(OPTIONS[name])) + "."
def wrong(node, tables, key, shown, start=(), value=None):
    if not key or any(t is None for t in tables): return
    if any(fits(t, key, start) for t in tables):
        if value is not None: bad_value(node, tables, key, value, shown)
    else: report(node, shown + ' has no option "' + key + '".' + instead(tables[0], key, shown.partition("(")[0].rpartition(".")[0] or shown))
def which(node): return kinds(node) or ([tk_class(node)] if tk_class(node) else [])
if tk_used and getattr(sys.modules.get("_tkinter") or load("_tkinter"), "TK_VERSION", "") == "8.6":
    CALLS = {"Canvas": {"itemconfig": "create_item", "itemconfigure": "create_item", "postscript": "postscript", **{k: k for k in OPTIONS if k[:7] == "create_" and k != "create_item"}},
        "Menu": {"entryconfig": "entry", "entryconfigure": "entry", **{k: k for k in OPTIONS if k[:4] == "add_"}}, "Listbox": {"itemconfig": "item", "itemconfigure": "item"}, "Text": {"tag_config": "tag", "tag_configure": "tag"},
        "Treeview": {"tag_configure": "tree.tag", "heading": "tree.heading", "column": "tree.column", "insert": "tree.insert", "item": "tree.item"}, "Notebook": {"add": "ttk.Notebook.add", "tab": "ttk.Notebook.add"}}
    CALLS["ScrolledText"] = CALLS["Text"]
    goes_to = {id(a.value): ast.unparse(a.targets[0]) for a in ast.walk(tree) if isinstance(a, ast.Assign)}
    for n in ast.walk(tree):
        if isinstance(n, ast.Subscript) and isinstance(n.slice, ast.Constant) and isinstance(n.slice.value, str) and id(n) not in guarded:
            k = kinds(n.value)
            up = above.get(id(n))
            if k: wrong(n, [widget(x) for x in k], n.slice.value, ast.unparse(n.value), value=up.value if isinstance(up, ast.Assign) and n in up.targets else None)
        if not isinstance(n, ast.Call): continue
        given, kind = [k for k in n.keywords if k.arg], tk_class(n)
        if kind is not None:
            if id(n) in guarded: continue
            name = "Tk()" if kind.__name__ == "Tk" else "image" if kind.__name__ in ("PhotoImage", "BitmapImage") else "var" if kind.__name__ in ("StringVar", "IntVar", "DoubleVar", "BooleanVar") else widget(kind)
            for k in given:
                # Taken as "textvariable": no error, but the field stays empty.
                if k.arg == "text" and name and name.partition(".")[2] in ("Entry", "Spinbox", "Combobox") and isinstance(k.value, (ast.Constant, ast.JoinedStr)) and getattr(k.value, "value", 1) != "":
                    to = goes_to.get(id(n), "entry")
                    report(k, ast.unparse(n.func) + "(text=...) shows nothing. Write this after it: " + to + (".set(" if "Combo" in name else ".insert(0, ") + ast.unparse(k.value) + ").")
                elif name and k.arg not in ("master", "cnf", "name", "class_"): wrong(k, [name], k.arg, ast.unparse(n.func) if name != "Tk()" else "Tk()", value=k.value)
            continue
        if not isinstance(n.func, ast.Attribute): continue
        what, k = n.func.attr, which(n.func.value)
        if not k: continue
        shown = ast.unparse(n.func.value) if is_part(n.func.value) else k[0].__name__.lower()
        if what == "postscript" or id(n) in guarded: continue
        base = re.sub("_configure$", "", what) if what[:4] in ("pack", "grid", "plac") and what[:9] not in ("grid_rowc", "grid_colu") else what
        if what in ("config", "configure"): name = [widget(x) for x in k]
        elif base in ("pack", "grid", "place"): name = [base]
        elif what in ("columnconfigure", "rowconfigure", "grid_columnconfigure", "grid_rowconfigure"): name = ["cell"]
        elif what == "cget" and n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str):
            wrong(n, [widget(x) for x in k], n.args[0].value, shown); continue
        else: name = [CALLS.get(x.__name__, {}).get(what) for x in k]
        for x in given: wrong(x, name, x.arg, shown if what in ("config", "configure") else shown + "." + what + "()", ("cnf", "index", "option") if name != ["tree.insert"] else (), x.value)
def reads(key): return [n for n in ast.walk(tree) if isinstance(n, (ast.Name, ast.Attribute)) and isinstance(n.ctx, ast.Load) and key_of(n) == key]
for n in ast.walk(tree):
    if not isinstance(n, ast.Assign) or len(n.targets) != 1 or not isinstance(n.value, ast.Call): continue
    t, f = n.targets[0], n.value.func
    # entry = tk.Entry(root).pack() leaves entry empty.
    if is_part(t) and isinstance(f, ast.Attribute) and f.attr in ("pack", "grid", "place") and tk_class(f.value) and len(bound[key_of(t)]) == 1:
        if any(isinstance(above.get(id(r)), (ast.Attribute, ast.Subscript)) for r in reads(key_of(t))):
            shown = ast.unparse(t)
            report(n, shown + " stays empty, because " + f.attr + "() gives nothing back. Write two lines: " + shown + " = " + ast.unparse(f.value.func) + "(...) and then " + shown + "." + f.attr + "(...).")
    # askcolor() gives ((red, green, blue), "#rrggbb"). Only the second part is a colour that tkinter understands.
    if (isinstance(f, ast.Attribute) and f.attr == "askcolor" or isinstance(f, ast.Name) and f.id == "askcolor") and "askcolor" not in free_names:
        test = lambda r: isinstance(above.get(id(r)), (ast.If, ast.While, ast.BoolOp, ast.UnaryOp, ast.Compare, ast.IfExp))
        if isinstance(t, ast.Tuple) and len(t.elts) == 2 and all(isinstance(e, ast.Name) for e in t.elts):
            first, second = t.elts[0].id, t.elts[1].id
            bad = any(not test(r) and not isinstance(above.get(id(r)), (ast.Subscript, ast.For, ast.Starred)) for r in reads(first)) and all(test(r) for r in reads(second))
        else:
            first = ast.unparse(t)
            bad = is_part(t) and len(bound[key_of(t)]) == 1 and any(not test(r) for r in reads(key_of(t))) and not any(isinstance(above.get(id(r)), (ast.Subscript, ast.For, ast.Starred, ast.Return, ast.Call)) or isinstance(above.get(id(r)), ast.Assign) and isinstance(above[id(r)].targets[0], ast.Tuple) for r in reads(key_of(t)))
        if bad: report(n, 'askcolor() gives back ((red, green, blue), "#rrggbb"), and only the second part can be used as a colour. Write ' + first + " = " + ast.unparse(n.value) + "[1].")

# A picture of the canvas that is empty, cannot be opened, or shows something else.
if canvases:
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, (ast.Attribute, ast.Name))]
    def called(n): return getattr(n.func, "attr", getattr(n.func, "id", ""))
    used = {called(n) for n in calls} | {n.id for n in loads} | {n.value.id + "." + n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)}
    PICTURE, texts = re.compile("[.](png|jpe?g|bmp|gif|webp)$", re.I), [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
    def meant_as_picture(call):
        # By the name of the file, or by what the program offers in its dialog.
        file = next((k.value for k in call.keywords if k.arg == "file"), None)
        if isinstance(file, ast.Constant): return bool(PICTURE.search(str(file.value)))
        return any(PICTURE.search(t) for t in texts) and not any(re.search("[.]e?ps$", t, re.I) for t in texts)
    result = next((saved_to(n) for n in calls if called(n) == "save" and n.args), "path")
    def near(n):
        while n is not None and not isinstance(n, FUNCTIONS): n = above.get(id(n))
        return {x.attr for x in ast.walk(n or tree) if isinstance(x, ast.Attribute)}
    def larger():
        # How large Windows shows everything, in percent. A program does not hear about it, unless it asks.
        try:
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
            return round(ctypes.windll.user32.GetDpiForSystem() / 0.96)
        except Exception: return 100
    for n in calls:
        what, owner = called(n), n.func.value if isinstance(n.func, ast.Attribute) else None
        kind = {k.__name__ for k in kinds(owner)} if owner is not None else set()
        if what == "postscript" and kind == {"Canvas"}:
            shown, bad = ast.unparse(owner), [k.arg for k in n.keywords if k.arg and not fits("postscript", k.arg)]
            if bad and id(n) not in guarded: report(n, shown + '.postscript() has no option "' + bad[0] + '".' + picture(n, shown, saved_to(n)))
            elif {"ImageGrab", "ImageDraw", "subprocess", "EpsImagePlugin"} & used: pass
            elif "Image.open" in used:
                if not any(shutil.which(g) for g in ("gswin64c", "gswin32c", "gs")): report(n, "Pillow can only read what postscript() writes with the program Ghostscript, and that is not on this PC." + picture(n, shown, result))
            elif meant_as_picture(n): report(n, "postscript() writes a PostScript file, whatever its name ends with, and picture programs cannot open that." + picture(n, shown, saved_to(n)))
        elif what == "write" and kind == {"PhotoImage"}:
            if stays_empty(owner): report(n, "Nothing is ever drawn into " + ast.unparse(owner) + ", so the saved picture is empty." + picture(n, canvases[0], saved_to(n)))
        elif ast.unparse(n.func) == "Image.new":
            if "save" in used and not {"ImageDraw", "ImageDraw.Draw", "Draw", "ImageGrab", "Image.open", "paste", "putpixel", "putdata", "load", "frombytes", "alpha_composite", "fromarray", "composite", "blend", "merge", "putalpha"} & used:
                report(n, "Nothing is ever drawn into this picture, so it stays empty." + picture(n, canvases[0], result))
        elif what == "grab" and ("ImageGrab" in ast.unparse(n.func) or origin.get("grab", ("",))[0] == "PIL.ImageGrab"):
            if any(k.arg == "window" for k in n.keywords): pass
            elif not n.args and not n.keywords:
                # A drawing program, and no program for screenshots.
                if "<B1-Motion>" in texts and {"create_line", "create_oval"} & used and not {"crop", "ImageTk", "withdraw", "iconify"} & used: report(n, "ImageGrab.grab() takes a picture of the whole screen, not of the drawing." + picture(n, canvases[0], result))
            elif "bbox" in near(n) and not {"winfo_rootx", "winfo_pointerx"} & near(n): report(n, "bbox() counts from the corner of the canvas, but ImageGrab from the corner of the screen." + picture(n, canvases[0], result))
            elif "winfo_rootx" in near(n) and not re.search(b"dpi_?aware", source, re.I) and larger() != 100: report(n, "Windows shows everything at " + str(larger()) + " % here, and ImageGrab then cuts out the wrong part of the screen." + picture(n, canvases[0], result))

# A function that changes something from outside has to say so. Without that Python takes the name as a new one.
def arguments(a): return {x.arg for x in a.posonlyargs + a.args + a.kwonlyargs + [y for y in (a.vararg, a.kwarg) if y]}
def events(f):
    # What a function does with names, in the order in which it happens: name, read or set, where, the loops around it, and how it is set.
    out = []
    def maybe(loops): return tuple((i, True) for i, _ in loops)
    def go(n, loops, how=""):
        if n is None: return
        if isinstance(n, list):
            for x in n: go(x, loops, how)
        elif isinstance(n, FUNCTIONS + (ast.Lambda,)):
            go(getattr(n, "decorator_list", []) + n.args.defaults + [d for d in n.args.kw_defaults if d], loops)
            if not isinstance(n, ast.Lambda): out.append((n.name, "set", n, loops, "def"))
        elif isinstance(n, ast.ClassDef): go(n.decorator_list + n.bases + [k.value for k in n.keywords], loops); out.append((n.name, "set", n, loops, "def"))
        elif isinstance(n, ast.Assign): go(n.value, loops); go(n.targets, loops, "=")
        elif isinstance(n, ast.AugAssign):
            if isinstance(n.target, ast.Name): out.append((n.target.id, "read", n.target, loops, "+=")); go(n.value, loops); out.append((n.target.id, "set", n.target, loops, "+="))
            else: go(n.target, loops); go(n.value, loops)
        elif isinstance(n, (ast.AnnAssign, ast.NamedExpr)):
            if n.value is not None: go(n.value, loops); go(n.target, loops, "=")
        elif isinstance(n, (ast.For, ast.AsyncFor, ast.While)):
            inner = maybe(loops) + ((id(n), any(isinstance(x, ast.Continue) for x in ast.walk(n))),)
            if isinstance(n, ast.While): go(n.test, inner)
            else: go(n.iter, loops); go(n.target, inner, "for")
            go(n.body, inner); go(n.orelse, maybe(loops))
        elif isinstance(n, (ast.If, ast.IfExp)): go(n.test, loops); go(n.body, maybe(loops)); go(n.orelse, maybe(loops))
        elif isinstance(n, ast.BoolOp): go(n.values[0], loops); go(n.values[1:], maybe(loops))
        elif isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            go(n.generators[0].iter, loops)
            own = {x.id for g in n.generators for x in ast.walk(g.target) if isinstance(x, ast.Name)}
            for x in ast.walk(n):
                if isinstance(x, ast.Name) and isinstance(x.ctx, ast.Load) and x.id not in own: out.append((x.id, "read", x, maybe(loops), ""))
        elif isinstance(n, ast.Name): out.append((n.id, "set" if isinstance(n.ctx, ast.Store) else "read", n, loops, how))
        elif isinstance(n, ast.ExceptHandler):
            go(n.type, loops)
            if n.name: out.append((n.name, "set", n, loops, "as"))
            go(n.body, maybe(loops))
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            for a in n.names: out.append(((a.asname or a.name).split(".")[0], "set", n, loops, "import"))
        elif isinstance(n, ast.Try): go(n.body, maybe(loops)); go(n.handlers, maybe(loops)); go(n.orelse, maybe(loops)); go(n.finalbody, maybe(loops))
        else:
            for c in ast.iter_child_nodes(n): go(c, loops, how if isinstance(n, (ast.Tuple, ast.List, ast.Starred)) else "")
    go(f.body, ())
    return out
def direct(f, kind):
    todo, out = list(f.body), set()
    while todo:
        n = todo.pop()
        if isinstance(n, kind): out |= set(n.names)
        if not isinstance(n, FUNCTIONS + (ast.Lambda, ast.ClassDef)): todo.extend(ast.iter_child_nodes(n))
    return out
table = {}
for f in ast.walk(tree):
    if isinstance(f, FUNCTIONS):
        e, declared = events(f), direct(f, (ast.Global, ast.Nonlocal))
        table[id(f)] = (f, e, {x[0] for x in e if x[1] == "set"} - arguments(f.args) - declared, declared)
def at_top(part):
    if isinstance(part, FUNCTIONS + (ast.ClassDef, ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)): return set()
    return ({part.id} if isinstance(part, ast.Name) and isinstance(part.ctx, ast.Store) else set()).union(*[at_top(c) for c in ast.iter_child_nodes(part)])
module = set().union(*[at_top(part) for part in tree.body])
module |= {x for f in ast.walk(tree) if isinstance(f, FUNCTIONS) for x in direct(f, ast.Global)}
def scopes(node, around):
    for n in ast.iter_child_nodes(node):
        if isinstance(n, FUNCTIONS): forgotten(n, around); scopes(n, around + [n])
        else: scopes(n, around)
def forgotten(f, around):
    _, happens, mine, _ = table[id(f)]
    if any(isinstance(n, ast.ExceptHandler) and n.type is not None and re.search("NameError|UnboundLocalError", ast.unparse(n.type)) for n in ast.walk(f)): return
    def home(name):
        if any(name in table[id(g)][2] or name in arguments(g.args) for g in around): return "nonlocal"
        return "global" if name in module else "python" if hasattr(builtins, name) else ""
    done, early, late = set(), {}, {}
    for i, (name, what, node, loops, how) in enumerate(happens):
        if name not in mine or name in done: continue
        done.add(name)
        if what == "set": continue
        # In a loop, a later line may have set it the round before.
        unsure = {l for l, c in loops if c}
        if home(name) and not any(x[0] == name and x[1] == "set" and unsure & {l for l, _ in x[3]} for x in happens[i + 1:]): early[name] = node
    inner = {n.id for n in ast.walk(f) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
    for name in mine - inner - set(early):
        sets = [x for x in happens if x[0] == name and x[1] == "set"]
        # Only when another function uses the one outside. An unused name of its own is no mistake.
        if home(name) in ("nonlocal", "global") and all(x[4] == "=" for x in sets) and any(id(g) != id(f) and name not in m and name not in arguments(g.args) and any(x[0] == name and x[1] == "read" for x in e) for g, e, m, _ in table.values()): late[name] = sets[0][2]
    for kind in ("nonlocal", "global"):
        now, then = [x for x in early if home(x) == kind], [x for x in late if home(x) == kind]
        if now or then:
            line = "Write this as the first line of " + f.name + "(): " + kind + " " + ", ".join(sorted(now + then))
            if now: report(early[now[0]], f.name + "() stops here, because it changes " + ", ".join(sorted(now)) + " from outside without saying so. " + line)
            else: report(late[then[0]], f.name + "() gives " + ", ".join(sorted(then)) + " a new value only for itself, and nothing outside changes. " + line)
    for name in early:
        if home(name) == "python": report(early[name], name + " is a function of Python itself, and " + f.name + "() uses the same name for something else. Choose another name.")
scopes(tree, [])

# What a window calls when something happens, and with how many values.
free, methods = {}, {}
inside = {id(f) for c in classes for f in c.body if isinstance(f, FUNCTIONS)}
for f in ast.walk(tree):
    if isinstance(f, FUNCTIONS) and id(f) not in inside: free.setdefault(f.name, []).append(f)
taken = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load)} | {n.arg for n in ast.walk(tree) if isinstance(n, ast.arg)}
def takes(a, bound):
    if a.kwonlyargs and any(d is None for d in a.kw_defaults): return None
    names = a.posonlyargs + a.args
    return max(0, len(names) - len(a.defaults) - bound), 999 if a.vararg else len(names) - bound
def callee(node, me, own):
    if isinstance(node, ast.Name) and node.id not in taken and len(free.get(node.id, [])) == 1: return free[node.id][0], 0, node.id
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == me and len(own.get(node.attr, [])) == 1 and node.attr not in assigned: return own[node.attr][0], 1, node.attr
    return None, 0, ""
assigned = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)}
def returns(f):
    # Does it give anything back? Functions inside it do not count.
    todo = list(f.body)
    while todo:
        n = todo.pop()
        if isinstance(n, ast.Return) and n.value is not None and not (isinstance(n.value, ast.Constant) and n.value.value is None) or isinstance(n, (ast.Yield, ast.YieldFrom)): return True
        if not isinstance(n, FUNCTIONS + (ast.Lambda, ast.ClassDef)): todo.extend(ast.iter_child_nodes(n))
    return False
def handler(node, count, what, me, own):
    if isinstance(node, ast.Lambda): f, bound, name, args = node, 0, "this lambda", node.args
    elif isinstance(node, ast.Call):
        f, bound, name = callee(node.func, me, own)
        if f is not None and plain(f) and isinstance(f, ast.FunctionDef) and not returns(f):
            shown = ast.unparse(node.func)
            report(node, shown + "(" + ("..." if node.args or node.keywords else "") + ") runs at once here, not when " + what[0] + ". Write " + (shown if not node.args and not node.keywords else "lambda" + (" event" if count == 1 and what[1] == "the event" else "") + ": " + ast.unparse(node)) + " instead.")
        return
    else:
        f, bound, name = callee(node, me, own)
        if f is None or not plain(f): return
        args = f.args
    low_high = takes(args, bound)
    if low_high is None or low_high[0] <= count <= low_high[1]: return
    given = "nothing" if count == 0 else what[1]
    text = "when " + what[0] + ", " + name + " is given " + given + ", but it "
    if low_high[1] < count:
        text += "takes " + ("nothing" if low_high[1] == 0 else "only " + str(low_high[1])) + "."
        if count == 1 and what[1] == "the event": text += " Write " + ("lambda event: ..." if isinstance(f, ast.Lambda) else "def " + name + "(" + (args.args[0].arg + ", " if bound else "") + "event=None):")
    else: text += "needs " + str(low_high[0]) + " value" + ("s" if low_high[0] > 1 else "") + "." + ("" if isinstance(f, ast.Lambda) else " Use lambda: " + ast.unparse(node) + "(...)" if count == 0 else "")
    report(node, text)
def told(widget, command, me, own):
    which = {k.__name__ for k in kinds(widget)}
    if which and which <= {"Button", "Checkbutton", "Radiobutton", "Spinbox"}: handler(command, 0, ("it is clicked", ""), me, own)
    if which == {"Scale"}: handler(command, 1, ("it is moved", "the new value"), me, own)
def look(part, me, own):
    for n in part:
        if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Subscript) and isinstance(n.targets[0].slice, ast.Constant) and n.targets[0].slice.value == "command": told(n.targets[0].value, n.value, me, own)
        if not isinstance(n, ast.Call) or any(isinstance(a, ast.Starred) for a in n.args): continue
        name = n.func.attr if isinstance(n.func, ast.Attribute) else n.func.id if isinstance(n.func, ast.Name) else ""
        text = lambda i: n.args[i].value if len(n.args) > i and isinstance(n.args[i], ast.Constant) and isinstance(n.args[i].value, str) else ""
        extra = {k.arg: k.value for k in n.keywords}
        for at, attr in ((0, ("bind", "bind_all")), (1, ("tag_bind", "bind_class"))):
            if isinstance(n.func, ast.Attribute) and name in attr and text(at)[:1] == "<" and text(at)[-1:] == ">" and len(n.args) > at + 1: handler(n.args[at + 1], 1, (text(at) + " happens", "the event"), me, own)
        if "command" in extra and name in ("Button", "Checkbutton", "Radiobutton", "Spinbox", "add_command", "add_checkbutton", "add_radiobutton"): handler(extra["command"], 0, ("it is clicked", ""), me, own)
        if "command" in extra and name == "Scale": handler(extra["command"], 1, ("it is moved", "the new value"), me, own)
        if "command" in extra and name in ("config", "configure") and isinstance(n.func, ast.Attribute): told(n.func.value, extra["command"], me, own)
        if name == "after" and isinstance(n.func, ast.Attribute) and len(n.args) > 1 and tk_used: handler(n.args[1], len(n.args) - 2, ("the time is up", str(len(n.args) - 2) + " value" + ("s" if len(n.args) > 3 else "")), me, own)
        if name == "protocol" and text(0)[:3] == "WM_" and len(n.args) > 1: handler(n.args[1], 0, ("the window is closed", ""), me, own)
        if name == "trace_add" and len(n.args) > 1: handler(n.args[1], 3, ("the variable changes", "3 values"), me, own)
        if name == "Thread" and "target" in extra and not {"args", "kwargs", None} & set(extra): handler(extra["target"], 0, ("the thread starts", ""), me, own)
within = {id(n) for c in classes for f in c.body if isinstance(f, FUNCTIONS) for n in ast.walk(f)}
look([n for n in ast.walk(tree) if id(n) not in within and id(n) not in guarded], None, {})
for c in classes:
    own = {}
    for f in c.body:
        if isinstance(f, FUNCTIONS): own.setdefault(f.name, []).append(f)
    for f in c.body:
        if isinstance(f, FUNCTIONS): look([n for n in ast.walk(f) if id(n) not in guarded], f.args.args[0].arg if f.args.args and plain(f) else None, own)

# ~/Desktop is not there when OneDrive keeps the desktop. A file saved to it is an error, or lands where nobody looks.
desktop = sys.argv[2] if len(sys.argv) > 2 else ""
if desktop and not re.search("OneDrive|winreg|FolderPath|isdir|is_dir", ast.unparse(tree)):
    for n in ast.walk(tree):
        if not isinstance(n, ast.Constant) or not isinstance(n.value, str) or "\n" in n.value: continue
        value, up = n.value.replace("\\", "/"), above.get(id(n))
        part = isinstance(up, ast.Call) and getattr(up.func, "attr", getattr(up.func, "id", "")) in ("join", "joinpath", "Path", "PurePath", "WindowsPath") or isinstance(up, ast.BinOp) and isinstance(up.op, ast.Div)
        if re.match(r"(?:~|[a-z]:/users/[^/]+)/desktop(?:/|$)", value, re.I) or re.match("/desktop(?:/|$)", value, re.I) and isinstance(up, (ast.JoinedStr, ast.BinOp)) or part and re.match("desktop(?:/|$)", value, re.I):
            names_here = [x.value for x in ast.walk(tree) if isinstance(x, ast.Constant) and isinstance(x.value, str) and re.fullmatch(r"[\w -]+\.\w{1,5}", x.value)]
            name = value.split("/")[-1] if "." in value.split("/")[-1] else names_here[0] if names_here else "data.txt"
            report(n, "there is no folder ~/Desktop on this PC. Keep the file next to the program: os.path.join(os.path.dirname(os.path.abspath(__file__)), \"" + name + "\"). If it has to be on the desktop, that is " + desktop)
            break
if found:
    sys.stderr.write("\n".join("line " + str(l) + ": " + t for l, t in sorted(set(found))[:6]))
    sys.exit(4)
