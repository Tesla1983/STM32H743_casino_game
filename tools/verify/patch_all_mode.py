# -*- coding: utf-8 -*-
"""patch_rounds_pages.py 支持 all 替换模式。"""
import io
p = "tools/verify/patch_rounds_pages.py"
s = io.open(p, encoding="utf-8").read()

old_fn = '''def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for old, new in pairs:
        c = s.count(old)
        if c == 1:
            s = s.replace(old, new); changed += 1
        elif c == 0 and s.count(new) >= 1:
            pass  # 已应用过（幂等）
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)'''
new_fn = '''def patch(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    changed = 0
    for item in pairs:
        old, new = item[0], item[1]
        expect_all = len(item) > 2 and item[2] == "all"
        c = s.count(old)
        if c == 0:
            if s.count(new) >= 1 or expect_all:
                pass  # 已应用过（幂等）
            else:
                raise AssertionError((path, old[:70], 0))
        elif expect_all:
            s = s.replace(old, new); changed += c
        elif c == 1:
            s = s.replace(old, new); changed += 1
        else:
            raise AssertionError((path, old[:70], c))
    io.open(path, "w", encoding="utf-8", newline="").write(s)
    print(path, "changed:", changed)'''
assert s.count(old_fn) == 1, "patch fn not found"
s = s.replace(old_fn, new_fn)

r1 = '("try{ localStorage.removeItem(LS.hand); }catch(e2){}",\n \'roundClear("blackjack:hand", LS.hand);\'),'
r1n = '("try{ localStorage.removeItem(LS.hand); }catch(e2){}",\n \'roundClear("blackjack:hand", LS.hand);\', "all"),'
assert s.count(r1) == 1
s = s.replace(r1, r1n)
r2 = '("try{ localStorage.removeItem(LS.hand); }catch(e){}",\n \'roundClear("blackjack:hand", LS.hand);\'),'
r2n = '("try{ localStorage.removeItem(LS.hand); }catch(e){}",\n \'roundClear("blackjack:hand", LS.hand);\', "all"),'
assert s.count(r2) == 1
s = s.replace(r2, r2n)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print("OK")
