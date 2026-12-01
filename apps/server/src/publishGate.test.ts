import { isBlankPublishField, publishFieldsRejected } from '@gteam/shared';

describe('发布必填', () => {
  const blanks = [
    null,
    undefined,
    '',
    '   ',
    '\n\t',
    '无',
    '无。',
    '（无）',
    '「无」',
    'TODO',
    'todo',
    'Todo',
    'ＴＯＤＯ',
    'TODO：',
    '「TODO」',
    '待填写',
    '待填写.',
    '- 待填写',
    '1. 待填写',
    '无、TODO',
    '无\nTODO\n待填写',
    '无\u200b'
  ];

  it('空和只写占位算没填', () => {
    for (const value of blanks) {
      expect(isBlankPublishField(value)).toBe(true);
    }
  });

  it('写了别的内容就不算占位', () => {
    const filled = [
      '没有跑端到端',
      '请确认接口字段',
      '暂无',
      '暂无更多问题',
      '无其他',
      '待填写一下',
      '还有 TODO 要补登录态',
      '没有跑端到端，暂无阻塞',
      '404 页面没打开',
      '3 个页面没测',
      '99'
    ];
    for (const value of filled) {
      expect(isBlankPublishField(value)).toBe(false);
    }
  });

  it('两项里有一项没填就拒绝', () => {
    expect(publishFieldsRejected('无', '请确认接口字段')).toBe(true);
    expect(publishFieldsRejected('没有跑端到端', '待填写')).toBe(true);
    expect(publishFieldsRejected('', '')).toBe(true);
    expect(publishFieldsRejected('TODO', '无')).toBe(true);
    expect(publishFieldsRejected(null, '请确认接口字段')).toBe(true);
    expect(publishFieldsRejected('没有跑端到端，暂无阻塞', '还有 TODO 要补登录态')).toBe(false);
  });
});
