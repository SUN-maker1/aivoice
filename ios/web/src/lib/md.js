/** 原版 static/index.html 里的轻量 Markdown 渲染，逐行照搬，保证输出一致 */
import hljs from 'highlight.js/lib/common';
import katex from 'katex';
export function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/* ---------------- LaTeX 公式（KaTeX） ----------------
   在转义与解析前把 $...$ / $$...$$ 换成占位符，渲染完再回填；
   跳过代码围栏内的内容；行内公式要求"长得像数学"，避免把价格 $100 误判。 */
function renderMath(tex, display) {
    try {
        return katex.renderToString(tex, { throwOnError: false, displayMode: display });
    }
    catch {
        return escapeHtml(tex);
    }
}
function looksLikeMath(s) {
    return /[\\^_{}]/.test(s) || /[a-zA-Z]\s*[=<>±]/.test(s);
}
function extractMathLines(lines, store) {
    let fenced = false;
    return lines.map((line) => {
        if (/^```/.test(line.trim())) {
            fenced = !fenced;
            return line;
        }
        if (fenced)
            return line;
        let out = line.replace(/\$\$([^$]+?)\$\$/g, (_m, tex) => {
            store.push(renderMath(tex, true));
            return `\u0001M${store.length - 1}\u0001`;
        });
        out = out.replace(/\$([^\s$][^$\n]{0,300}?)\$/g, (m, tex) => {
            if (!looksLikeMath(tex))
                return m;
            store.push(renderMath(tex, false));
            return `\u0001M${store.length - 1}\u0001`;
        });
        return out;
    });
}
function subMath(html, store) {
    if (!store.length)
        return html;
    return html.replace(/\u0001M(\d+)\u0001/g, (_m, i) => store[Number(i)] ?? '');
}
/* ---------------- 代码高亮（highlight.js） ---------------- */
function preHtml(rawCode, lang) {
    let body;
    try {
        body =
            lang && hljs.getLanguage(lang)
                ? hljs.highlight(rawCode, { language: lang, ignoreIllegals: true }).value
                : hljs.highlightAuto(rawCode).value;
    }
    catch {
        body = escapeHtml(rawCode);
    }
    return `<div class="code-block"><pre class="codeblock"><code class="hljs">${body}</code></pre><div class="code-foot"><span class="code-lang">${escapeHtml(lang || '代码')}</span><button class="code-copy" type="button">复制</button></div></div>`;
}
function inline(s) {
    return s
        .replace(/`([^`]+)`/g, '<code class="inline">$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
        .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
}
export function mdToHtml(src) {
    const store = [];
    const mathSrc = extractMathLines((src || '').split('\n'), store).join('\n');
    const raw = escapeHtml(mathSrc);
    const rawLines = mathSrc.split('\n');
    const lines = raw.split('\n');
    const out = [];
    let code = null;
    let codeLang = '';
    let list = null;
    const closeList = () => {
        if (list) {
            out.push(`</${list}>`);
            list = null;
        }
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fence = line.trim().match(/^```(\w+)?/);
        if (fence) {
            if (code === null) {
                closeList();
                code = [];
                codeLang = fence[1] || '';
            }
            else {
                out.push(preHtml(code.join('\n'), codeLang));
                code = null;
                codeLang = '';
            }
            continue;
        }
        if (code !== null) {
            code.push(rawLines[i] ?? '');
            continue;
        }
        if (!line.trim()) {
            closeList();
            continue;
        }
        const h = line.match(/^(#{1,3})\s+(.*)$/);
        if (h) {
            closeList();
            out.push(`<div class="h${h[1].length}">${inline(h[2])}</div>`);
            continue;
        }
        if (/^>\s?/.test(line)) {
            closeList();
            out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`);
            continue;
        }
        if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
            closeList();
            out.push('<hr>');
            continue;
        }
        // 表格：| a | b | 紧跟 | --- | --- |
        const isRow = /^\s*\|.*\|\s*$/.test(line);
        const sep = lines[i + 1] || '';
        if (isRow && /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(sep)) {
            closeList();
            const cells = (ln) => ln
                .trim()
                .replace(/^\||\|$/g, '')
                .split('|')
                .map((c) => c.trim());
            const head = cells(line);
            const rows = [];
            i++; // 跳过分隔行
            while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) {
                i++;
                rows.push(cells(lines[i]));
            }
            let html = '<div class="table-wrap"><table><thead><tr>' +
                head.map((c) => `<th>${inline(c)}</th>`).join('') +
                '</tr></thead><tbody>';
            for (const r of rows) {
                html += '<tr>' + head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('') + '</tr>';
            }
            out.push(html + '</tbody></table></div>');
            continue;
        }
        const ul = line.match(/^\s*[-*+]\s+(.*)$/);
        const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
        if (ul || ol) {
            const type = ul ? 'ul' : 'ol';
            if (list !== type) {
                closeList();
                out.push(`<${type}>`);
                list = type;
            }
            out.push(`<li>${inline((ul || ol)[1])}</li>`);
            continue;
        }
        closeList();
        out.push(`<p>${inline(line)}</p>`);
    }
    if (code !== null)
        out.push(preHtml(code.join('\n'), codeLang));
    closeList();
    return subMath(out.join(''), store);
}
function riskyBoundary(line) {
    return /^\s*(?:[-*+]|\d+[.)])\s/.test(line) || /^\s*\|/.test(line) || /^\s{2,}\S/.test(line);
}
function stableMarkdownSplit(src) {
    const lines = src.split('\n');
    let offset = 0;
    let fenced = false;
    let stableEnd = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^```/.test(line.trim()))
            fenced = !fenced;
        if (!fenced && !line.trim()) {
            const prev = lines[i - 1] || '';
            const next = lines[i + 1] || '';
            // 只在不会切开列表、表格、代码块或段落延续的位置缓存。
            if (!riskyBoundary(prev) && !riskyBoundary(next)) {
                stableEnd = Math.min(src.length, offset + line.length + 1);
            }
        }
        offset += line.length + 1;
    }
    return { stable: src.slice(0, stableEnd), tail: src.slice(stableEnd) };
}
/** 从原始 Markdown 里提取所有围栏代码块（未转义原文），供 Artifacts 预览等使用 */
export function extractCodeBlocks(src) {
    const blocks = [];
    let cur = null;
    let lang = '';
    for (const line of (src || '').split('\n')) {
        const m = line.trim().match(/^```(\w+)?/);
        if (m) {
            if (cur === null) {
                cur = [];
                lang = m[1] || '';
            }
            else {
                blocks.push({ lang, code: cur.join('\n') });
                cur = null;
            }
            continue;
        }
        if (cur !== null)
            cur.push(line);
    }
    if (cur !== null)
        blocks.push({ lang, code: cur.join('\n') });
    return blocks;
}
export function createStreamMarkdownRenderer() {
    let cachedSource = '';
    let cachedHtml = '';
    return (src) => {
        if (!src) {
            cachedSource = '';
            cachedHtml = '';
            return '';
        }
        if (cachedSource && !src.startsWith(cachedSource)) {
            cachedSource = '';
            cachedHtml = '';
        }
        const { stable, tail } = stableMarkdownSplit(src);
        let html = '';
        if (stable) {
            if (stable === cachedSource)
                html = cachedHtml;
            else if (cachedSource && stable.startsWith(cachedSource)) {
                html = cachedHtml + mdToHtml(stable.slice(cachedSource.length));
            }
            else
                html = mdToHtml(stable);
            cachedSource = stable;
            cachedHtml = html;
        }
        return html + (tail ? mdToHtml(tail) : '');
    };
}
