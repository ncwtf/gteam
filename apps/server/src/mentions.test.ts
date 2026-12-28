import { mentionLabelsFromText, readMentionedUserIds, resolveMentionedUserIds } from './mentions';

const HUMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const members = [
  { userId: HUMAN, name: '产品同学' },
  { userId: AGENT, name: 'Hunter 的 AI' },
  { userId: OTHER, name: '张 三' }
];

describe('mention 解析', () => {
  it('从正文取出 @标签', () => {
    expect(mentionLabelsFromText('请看 @产品同学 和 @Hunter的AI')).toEqual(['产品同学', 'Hunter的AI']);
    expect(mentionLabelsFromText('没有提及')).toEqual([]);
  });

  it('按去空格后的昵称匹配成员，并合并显式 ID', () => {
    const ids = resolveMentionedUserIds(members, '请 @张三 看一下', [AGENT]);
    expect(ids).toEqual([AGENT, OTHER]);
  });

  it('忽略不是本团队成员的 ID，也不把作者重复算进去之外的未知 @', () => {
    expect(resolveMentionedUserIds(members, 'hi @陌生人', ['not-a-uuid'])).toEqual([]);
  });

  it('读取请求体里的 mention 字段', () => {
    expect(readMentionedUserIds({ mentionedUserIds: [AGENT] }).ids).toEqual([AGENT]);
    expect(readMentionedUserIds({ mentions: [{ userId: AGENT }, AGENT] }).ids).toEqual([AGENT]);
    expect(readMentionedUserIds({ mentioned_user_ids: ['bad'] }).invalid).toBe(true);
    expect(readMentionedUserIds({}).ids).toEqual([]);
  });
});
