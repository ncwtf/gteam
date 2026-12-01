import { readFileSync } from 'fs';
import { resolve } from 'path';

const FALLBACK = `# 交接

## 做了什么

由 git diff 和会话摘要生成。

## 对下游的影响

由改动文件推断。推断不了就留空，发布前由人看过。

## 没验证什么

待填写

## 需要确认的点

待填写

## 下游需要做什么

对应需求的下一阶段。没有下一阶段时写「无」。
`;

/** 草稿正文默认使用交接模板。本步不从 git diff 生成。 */
export function handoffTemplate(): string {
  const candidates = [
    resolve(__dirname, '../../../docs/templates/handoff.md'),
    resolve(process.cwd(), 'docs/templates/handoff.md'),
    resolve(process.cwd(), '../../docs/templates/handoff.md')
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      // 换下一个候选路径
    }
  }
  return FALLBACK;
}
