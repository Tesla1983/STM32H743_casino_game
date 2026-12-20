# -*- coding: utf-8 -*-
"""加固两个冒烟脚本：Linux/CI 兼容的浏览器参数、stderr 诊断、更长的就绪等待。"""
import io

for p in ["tools/verify/dice_browser_smoke.mjs", "tools/verify/pages_load_smoke.mjs"]:
    s = io.open(p, encoding="utf-8").read()

    # 1) spawn 参数：补 Linux 兼容项
    s = s.replace(
        '  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",',
        '  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",\n'
        '  "--disable-dev-shm-usage", "--no-first-run", "--disable-extensions",')

    # 2) stderr 捕获
    s = s.replace(
        '], { stdio: "ignore" });',
        '], { stdio: ["ignore", "ignore", "pipe"] });\n'
        'let errBuf = "";\n'
        'if (edge.stderr) edge.stderr.on("data", d => { if (errBuf.length < 4000) errBuf += d.toString(); });')

    # 3) 就绪等待拉长到 60 次；打印 stderr 尾部
    s = s.replace('for (let i = 0; i < 30; i++) {\n    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); break; }\n    catch { await sleep(300); }\n  }',
                  'for (let i = 0; i < 60; i++) {\n'
                  '    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); break; }\n'
                  '    catch { await sleep(300); }\n  }')

    for old in ['if (!list) throw new Error("Edge 调试端口未就绪");',
                'if (!list) throw new Error("Edge 调试端口未就绪");']:
        if old in s:
            s = s.replace(old,
                          'if (!list || !list.length) throw new Error("浏览器调试端口未就绪；stderr=" + errBuf.slice(-400));')

    io.open(p, "w", encoding="utf-8", newline="").write(s)
    print(p, "已加固")
