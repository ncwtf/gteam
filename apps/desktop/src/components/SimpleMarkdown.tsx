interface SimpleMarkdownProps {
  children: string;
}

const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;
const STATUS_ANNOTATION = /\s*<!--gteam-status:(pending|fixed|retest_passed|retest_failed)-->\s*$/;

function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function renderLine(line: string): string {
  const task = line.match(TASK_LINE);
  if (task) {
    const indent = task[1].replace(/\t/g, '  ');
    const level = Math.floor(indent.length / 2);
    const checked = task[3].toLowerCase() === 'x';
    const text = escapeHtml(task[4].replace(STATUS_ANNOTATION, '').trimEnd());
    const pad = level * 16;
    return `<div class="md-task${checked ? ' checked' : ''}" style="padding-left:${pad}px"><span class="md-task-box">${checked ? '☑' : '☐'}</span> ${text}</div>`;
  }
  let html = escapeHtml(line);
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__(.*?)__/g, '<strong>$1</strong>');
  html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
  html = html.replace(/_(.*?)_/g, '<em>$1</em>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\[(.*?)\]\((.*?)\)/g, (_, linkText, url) => {
    const safeUrl = String(url).replace(/"/g, '&quot;');
    return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${linkText}</a>`;
  });
  if (/^### /.test(line)) return `<h3>${escapeHtml(line.slice(4))}</h3>`;
  if (/^## /.test(line)) return `<h2>${escapeHtml(line.slice(3))}</h2>`;
  if (/^# /.test(line)) return `<h1>${escapeHtml(line.slice(2))}</h1>`;
  if (!line.trim()) return '<br/>';
  return `<p>${html}</p>`;
}

function SimpleMarkdown({ children }: SimpleMarkdownProps) {
  const lines = String(children || '').split(/\r?\n/);
  const html = lines.map(renderLine).join('');
  return <div className="simple-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

export default SimpleMarkdown;
