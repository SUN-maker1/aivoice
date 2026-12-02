/**
 * 文件附件：选择 pdf/docx/xlsx/文本类 → /api/files 解析成纯文本 → 作为消息附件进入上下文。
 * 解析由服务端完成（库按需安装），前端只负责选择、上传与展示。
 */
import { state, toast } from './state';
import { apiHeaders, withToken } from './api';
const MAX_FILES = 3;
const MAX_SIZE = 25 * 1024 * 1024;
export function pickFiles() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept =
        '.pdf,.docx,.xlsx,.xls,.txt,.md,.csv,.json,.log,.py,.js,.ts,.html,.css,.xml,text/*,application/pdf';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.onchange = async () => {
        const list = [...(input.files || [])].slice(0, MAX_FILES);
        input.value = '';
        document.body.removeChild(input);
        if (!list.length)
            return;
        for (const f of list) {
            if (state.pendingFiles.length >= MAX_FILES) {
                toast('最多 3 个文件');
                break;
            }
            if (f.size > MAX_SIZE) {
                toast(f.name + ' 超过 25MB');
                continue;
            }
            const fd = new FormData();
            fd.append('file', f);
            try {
                const res = await fetch(withToken('/api/files'), { method: 'POST', headers: apiHeaders(), body: fd });
                const j = await res.json();
                if (j?.ok) {
                    state.pendingFiles.push({
                        name: j.name || f.name,
                        chars: j.chars,
                        truncated: !!j.truncated,
                        text: j.text,
                    });
                    toast('已解析：' + (j.name || f.name) + '（' + j.chars + ' 字）');
                }
                else {
                    toast(j?.error || f.name + ' 解析失败');
                }
            }
            catch (e) {
                toast(f.name + ' 上传失败：' + (e.message || ''));
            }
        }
    };
    input.click();
}
