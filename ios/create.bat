@echo off
chcp 65001 >nul
md static
:: main.py
echo from fastapi import FastAPI, Form > main.py
echo from fastapi.staticfiles import StaticFiles >> main.py
echo from fastapi.responses import JSONResponse >> main.py
echo import time >> main.py
echo import uuid >> main.py
echo. >> main.py
echo app = FastAPI() >> main.py
echo app.mount("/", StaticFiles(directory="static", html=True), name="static") >> main.py
echo. >> main.py
echo tasks = {} >> main.py
echo. >> main.py
echo @app.post("/api/submit_task") >> main.py
echo async def submit_task(prompt: str = Form(...)): >> main.py
echo     tid = str(uuid.uuid4()) >> main.py
echo     tasks[tid] = { >> main.py
echo         "id": tid, >> main.py
echo         "prompt": prompt, >> main.py
echo         "status": "running", >> main.py
echo         "log": "开始编译任务...\n" >> main.py
echo     } >> main.py
echo     def run_task(tid): >> main.py
echo         item = tasks[tid] >> main.py
echo         time.sleep(2) >> main.py
echo         item["log"] += "正在读取固件工程...\n" >> main.py
echo         time.sleep(3) >> main.py
echo         item["log"] += "make 编译成功！bin文件输出完成\n" >> main.py
echo         item["status"] = "done" >> main.py
echo     import threading >> main.py
echo     threading.Thread(target=run_task, args=(tid,)).start() >> main.py
echo     return JSONResponse({"task_id": tid}) >> main.py
echo. >> main.py
echo @app.get("/api/tasks") >> main.py
echo async def get_tasks(): >> main.py
echo     return JSONResponse([v for v in tasks.values()]) >> main.py
echo. >> main.py
echo @app.get("/api/task/{tid}/log") >> main.py
echo async def get_log(tid: str): >> main.py
echo     t = tasks.get(tid) >> main.py
echo     if not t: >> main.py
echo         return JSONResponse({"log": "任务不存在"}) >> main.py
echo     return JSONResponse({"log": t["log"]}) >> main.py
echo. >> main.py
echo if __name__ == "__main__": >> main.py
echo     import uvicorn >> main.py
echo     uvicorn.run("main:app", host="0.0.0.0", port=8080) >> main.py

:: index.html
echo ^<!DOCTYPE html^> > static\index.html
echo ^<html lang="zh-CN"^> >> static\index.html
echo ^<head^> >> static\index.html
echo ^<meta charset="UTF-8"^> >> static\index.html
echo ^<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no"^> >> static\index.html
echo ^<title^>固件编译控制台^</title^> >> static\index.html
echo ^<link rel="manifest" href="/manifest.json"^> >> static\index.html
echo ^<style^> >> static\index.html
echo *{box-sizing:border-box;margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif} >> static\index.html
echo body{background:#111;color:#eee;padding:16px;max-width:600px;margin:0 auto} >> static\index.html
echo .box{background:#222;border-radius:12px;padding:14px;margin-bottom:14px} >> static\index.html
echo textarea{width:100%%;background:#333;color:#fff;border:0;border-radius:8px;padding:12px;font-size:16px;min-height:90px} >> static\index.html
echo button{width:100%%;margin-top:10px;padding:12px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:17px} >> static\index.html
echo .task-item{padding:12px;border-bottom:1px solid #333} >> static\index.html
echo .status-running{color:#facc15} >> static\index.html
echo .status-done{color:#4ade80} >> static\index.html
echo .log{white-space:pre-wrap;font-family:monospace;font-size:13px;color:#ccc;max-height:240px;overflow:auto;margin-top:8px} >> static\index.html
echo ^</style^> >> static\index.html
echo ^</head^> >> static\index.html
echo ^<body^> >> static\index.html
echo ^<div class="box"^> >> static\index.html
echo   ^<h3^>提交编译任务^</h3^> >> static\index.html
echo   ^<textarea id="inputTxt" placeholder="输入编译指令，例如：编译ROG M607固件"^>^</textarea^> >> static\index.html
echo   ^<button onclick="submitTask()"^>提交任务^</button^> >> static\index.html
echo ^</div^> >> static\index.html
echo ^<div class="box"^> >> static\index.html
echo   ^<h3^>任务列表^</h3^> >> static\index.html
echo   ^<div id="taskList"^>^</div^> >> static\index.html
echo ^</div^> >> static\index.html
echo ^<script^> >> static\index.html
echo async function submitTask(){ >> static\index.html
echo   const txt = document.getElementById('inputTxt').value.trim() >> static\index.html
echo   if(!txt)return alert('请输入内容') >> static\index.html
echo   const fd = new FormData() >> static\index.html
echo   fd.append('prompt', txt) >> static\index.html
echo   await fetch('/api/submit_task', {method:'POST', body:fd}) >> static\index.html
echo   document.getElementById('inputTxt').value='' >> static\index.html
echo } >> static\index.html
echo async function refresh(){ >> static\index.html
echo   const res = await fetch('/api/tasks') >> static\index.html
echo   const list = await res.json() >> static\index.html
echo   const wrap = document.getElementById('taskList') >> static\index.html
echo   wrap.innerHTML='' >> static\index.html
echo   for(const t of list){ >> static\index.html
echo     const div = document.createElement('div') >> static\index.html
echo     div.className='task-item' >> static\index.html
echo     div.innerHTML=` >> static\index.html
echo       ^<div^>${t.prompt} ^<span class="status-${t.status}"^>${t.status==='running'?'编译中':'已完成'}^</span^>^</div^> >> static\index.html
echo       ^<div class="log"^>${t.log}^</div^> >> static\index.html
echo     ` >> static\index.html
echo     wrap.appendChild(div) >> static\index.html
echo   } >> static\index.html
echo } >> static\index.html
echo setInterval(refresh, 2500) >> static\index.html
echo refresh() >> static\index.html
echo ^</script^> >> static\index.html
echo ^</body^> >> static\index.html
echo ^</html^> >> static\index.html

:: manifest.json
echo { > static\manifest.json
echo   "name": "固件编译控制台", >> static\manifest.json
echo   "short_name": "编译控制台", >> static\manifest.json
echo   "start_url": "/", >> static\manifest.json
echo   "display": "standalone", >> static\manifest.json
echo   "background_color": "#111111", >> static\manifest.json
echo   "theme_color": "#222222", >> static\manifest.json
echo   "icons": [ >> static\manifest.json
echo     { >> static\manifest.json
echo       "src": "https://cdn.jsdelivr.net/npm/simple-icons@v11/icons/fastapi.svg", >> static\manifest.json
echo       "sizes": "128x128", >> static\manifest.json
echo       "type": "image/svg+xml" >> static\manifest.json
echo     } >> static\manifest.json
echo   ] >> static\manifest.json
echo } >> static\manifest.json

echo ✅ 文件全部生成完成！
echo 安装依赖：pip install fastapi uvicorn
echo 启动：python main.py
pause
