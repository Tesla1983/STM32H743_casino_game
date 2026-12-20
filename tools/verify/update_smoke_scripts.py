# -*- coding: utf-8 -*-
import io

# dice_browser_smoke.mjs
p = "tools/verify/dice_browser_smoke.mjs"
s = io.open(p, encoding="utf-8").read()
if "BROWSER_BIN" not in s:
    s = s.replace(
        'const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";',
        '/* 浏览器路径：环境变量 BROWSER_BIN 优先（CI 用 runner 自带 Chrome），回退本机 Edge */\n'
        'const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";')
    io.open(p, "w", encoding="utf-8", newline="").write(s)
    print("dice_browser_smoke 已参数化")

# pages_load_smoke.mjs
p = "tools/verify/pages_load_smoke.mjs"
s = io.open(p, encoding="utf-8").read()
if "BROWSER_BIN" not in s:
    s = s.replace(
        'const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";',
        '/* 浏览器路径：环境变量 BROWSER_BIN 优先（CI 用 runner 自带 Chrome），回退本机 Edge */\n'
        'const EDGE = process.env.BROWSER_BIN || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";')

old = '''  await loadPage("baccarat.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.baccarat.settleOf === "function" && typeof CasinoCore.baccarat.needBankerDraw === "function" && typeof CasinoCore.Wallet === "function"`,
  });
  await loadPage("blackjack.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
    engine: `typeof BJ !== "undefined" && typeof BJ.handValue === "function"`,
  });
  await loadPage("texas_holdem.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
  });'''
new = '''  await loadPage("slot_machine.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.Wallet === "function"`,
    text: `document.body && document.body.innerText.length > 50`,
  });
  await loadPage("baccarat.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.baccarat.settleOf === "function" && typeof CasinoCore.baccarat.needBankerDraw === "function" && typeof CasinoCore.Wallet === "function"`,
  });
  await loadPage("blackjack.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
    engine: `typeof BJ !== "undefined" && typeof BJ.handValue === "function"`,
  });
  await loadPage("dice.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.sicbo.settleOf === "function" && typeof CasinoCore.Wallet === "function"`,
  });
  await loadPage("texas_holdem.html", {
    core: `typeof CasinoCore !== "undefined" && typeof CasinoCore.rndInt === "function"`,
  });'''
if old in s:
    s = s.replace(old, new)
    s = s.replace("三页面加载冒烟全部通过", "五页面加载冒烟全部通过")
    s = s.replace("三游戏页面加载冒烟", "五游戏页面加载冒烟")
    io.open(p, "w", encoding="utf-8", newline="").write(s)
    print("pages_load_smoke 已覆盖五页")
else:
    print("pages_load_smoke: 目标段未找到（可能已改过）")
