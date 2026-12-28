# GTeam 0.6.10 文档增量编辑与同名文件替代

客户端和服务端都升级到 0.6.10 后可用。先用 `gteam_docs_read` 读取图书馆文档的 `document.id` 和 `document.revision`。

## 追加与局部替换

向 `gteam_docs_write` 传入以下字段即可追加。把示例 ID 和版本号换成刚刚读取的值。

```json
{
  "projectId": "<项目 ID>",
  "documentId": "<文档 ID>",
  "action": "append",
  "revision": 3,
  "idempotencyKey": "ticket-123-note-1",
  "content": "\n- [ ] 验证回滚"
}
```

追加按原样写入，包括换行。局部替换使用 `action=patch`，另传 `oldText` 指定唯一一段原文，`content` 为替换内容。允许删除片段，不允许清空文档。使用原始 Markdown 进行匹配，HTML 请先以 `raw=true` 读取。完整工具模式也可直接使用 `append_doc` 或 `patch_doc`，无需传 action。

- 每次新编辑使用新键（1 至 128 位英文字母、数字、点、冒号、下划线或短横线）。网络中断后，同一账号对同一文档用原参数和原键重试，会返回第一次写入的版本和 `replayed=true`。
- 版本过期、原文不唯一或键被复用于不同请求时，服务端返回 HTTP 409。重读、确认内容后用新键提交。旧版整篇写入和进度回填也会增加版本号。
- 增量接口为 `POST /api/documents/{documentId}/edits`，仅支持图书馆文本，排除版本草稿、上传文件和系统进度日志。普通整篇写入仍沿用原行为。

## 替代同名文件

用 `gteam_docs_write` 或 `upload_file` 上传时，显式填写 `replaceDocumentId` 为旧文件 ID。项目、目录、分区、标题、文件名和上传者须一致。普通和分片上传均支持。新文件有新 ID，旧文件标题会标注“已替代”，`metadata.supersededBy` 指向新 ID。旧链接仍读取旧内容。未传替代 ID 时保留原有重名检查。

SQL、JSON、XML 等常用文本可按扩展名识别。对历史二进制类型记录可使用 `repair_document_mimes` 修正。XML 下载仍采用附件隔离，文件正文搜索沿用 2 MiB 上限。
