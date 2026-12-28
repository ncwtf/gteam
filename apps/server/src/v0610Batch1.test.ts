import { computeDocumentPath, computeFolderPaths } from './folders';
import { buildContentSummary, buildSearchSnippet, looksLikeHtml, stripHtmlToText } from './docSummary';

describe('v0.6.10 Batch 1 服务端路径与轻量化摘要工具', () => {
  it('computeFolderPaths 为同名子目录生成无歧义完整路径并防循环', () => {
    const folders = [
      { id: 'f-fe', name: '前端', parent_type: 'project', parent_id: null },
      { id: 'f-fe-d', name: '2026-12-28', parent_type: 'folder', parent_id: 'f-fe' },
      { id: 'f-be', name: '后端', parent_type: 'project', parent_id: null },
      { id: 'f-be-d', name: '2026-12-28', parent_type: 'folder', parent_id: 'f-be' },
      { id: 'f-g', name: '规范', parent_type: 'global', parent_id: null },
      { id: 'cyc-a', name: 'A', parent_type: 'folder', parent_id: 'cyc-b' },
      { id: 'cyc-b', name: 'B', parent_type: 'folder', parent_id: 'cyc-a' }
    ];
    const map = computeFolderPaths(folders);
    expect(map.get('f-fe-d')).toBe('前端/2026-12-28');
    expect(map.get('f-be-d')).toBe('后端/2026-12-28');
    expect(map.get('f-g')).toBe('全局/规范');
    expect(map.get('cyc-a')).toBeTruthy();
    expect(map.get('cyc-b')).toBeTruthy();
  });

  it('computeDocumentPath 正确拼接目录路径、全局路径与根目录路径', () => {
    const folderPaths = new Map([['f-be-d', '后端/2026-12-28']]);
    expect(
      computeDocumentPath({ title: '接口.md', parent_type: 'folder', parent_id: 'f-be-d' }, folderPaths)
    ).toEqual({ path: '后端/2026-12-28/接口.md', folderPath: '后端/2026-12-28' });

    expect(
      computeDocumentPath({ title: '产品.md', parent_type: 'global', parent_id: null }, folderPaths)
    ).toEqual({ path: '全局/产品.md', folderPath: '全局' });

    expect(
      computeDocumentPath({ title: 'README.md', parent_type: 'project', parent_id: null }, folderPaths)
    ).toEqual({ path: 'README.md', folderPath: null });
  });

  it('stripHtmlToText / buildContentSummary / buildSearchSnippet 去除脚本样式并截取命中片段', () => {
    const html = '<!doctype html><html><head><style>.a{color:red}</style><script>var secret=1;</script></head><body><h1>标题</h1><p>这里有关键命中词GTeam整改方案以及更多细节说明。</p></body></html>';
    expect(looksLikeHtml({ mimeType: 'text/html', content: html })).toBe(true);
    const plain = stripHtmlToText(html);
    expect(plain).toContain('标题');
    expect(plain).toContain('GTeam整改方案');
    expect(plain).not.toContain('secret=1');
    expect(plain).not.toContain('color:red');

    const summary = buildContentSummary(html, { isHtml: true, maxLen: 20 });
    expect(summary.length).toBeLessThanOrEqual(20);

    const snippet = buildSearchSnippet(html, 'GTeam整改方案', { isHtml: true, maxLen: 40 });
    expect(snippet).toContain('GTeam整改方案');
  });
});
