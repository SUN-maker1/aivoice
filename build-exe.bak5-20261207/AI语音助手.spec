# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_data_files
from PyInstaller.utils.hooks import collect_submodules
from PyInstaller.utils.hooks import collect_all

datas = [('D:/work/aivoice/ios/web/dist', 'web/dist'), ('D:/work/aivoice/ios/static', 'static'), ('D:/work/aivoice/ios/market', 'market'), ('D:/work/aivoice/desktop/dist', 'desktop/dist'), ('D:/work/aivoice/ios/tools/lsp-packages', 'tools/lsp-packages')]
binaries = []
hiddenimports = ['websearch', 'mcpclient', 'gitpanel', 'extensions', 'memory', 'skills', 'mcpconfig', 'lspclient', 'planmode', 'loopguard', 'toolchain', 'harness']
datas += collect_data_files('webview')
datas += collect_data_files('certifi')
hiddenimports += collect_submodules('webview')
hiddenimports += collect_submodules('uvicorn')
tmp_ret = collect_all('pythonnet')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('clr_loader')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('qrcode')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]


a = Analysis(
    ['D:/work/aivoice/desktop.py'],
    pathex=['D:/work/aivoice/ios'],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=['C:/Python314/Lib/site-packages/webview/__pyinstaller'],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'matplotlib', 'numpy', 'pandas', 'IPython', 'pytest', 'PyInstaller'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='AI语音助手',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=['D:/work/aivoice/app.ico'],
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='AI语音助手',
)
