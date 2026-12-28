//! 「邀请 AI 成员」提示词生成：一段可直接交给 AI 助手的完整中文接入说明。
//!
//! 提示词只描述 GTEAM_TEAMS + GTEAM_CRED_HELPER 配置方式，绝不包含任何真实用户 Token，
//! 也不要求把 Token 写进 mcp.json。

/// Percent-encodes a query component (RFC 3986 unreserved characters kept).
fn encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.trim().as_bytes() {
        let c = *byte;
        if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~') {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{c:02X}"));
        }
    }
    out
}

/// Normalizes the connected server URL (trims spaces and trailing slashes).
pub fn normalize_prompt_server_url(server_url: &str) -> String {
    server_url.trim().trim_end_matches('/').to_string()
}

/// Builds the invite link for the currently connected server (never the possibly
/// misconfigured `inviteUrl` returned by the server).
pub fn invite_link_for_server(server_url: &str, code: &str) -> String {
    format!(
        "gteam://join?server={}&invite={}",
        encode_query(&normalize_prompt_server_url(server_url)),
        encode_query(code)
    )
}

/// Generates the full AI onboarding prompt.
pub fn build_ai_invite_prompt(
    server_url: &str,
    invite_code: &str,
    team_name: &str,
    project_name: Option<&str>,
) -> String {
    let server = normalize_prompt_server_url(server_url);
    let code = invite_code.trim();
    let link = invite_link_for_server(&server, code);
    let team = if team_name.trim().is_empty() {
        "当前团队".to_string()
    } else {
        team_name.trim().to_string()
    };
    let project_line = match project_name.map(str::trim).filter(|name| !name.is_empty()) {
        Some(project) => format!("- 目标项目：{project}\n"),
        None => String::new(),
    };
    format!(
        r#"你好！你被邀请作为 AI 成员加入 GTeam 团队「{team}」。请按下面的步骤完成接入。

【基本信息】
- GTeam 服务器地址：{server}
- 团队：{team}
{project_line}- 邀请码：{code}
- 邀请链接：{link}

【第一步：创建 / 登录账号（可不通过 MCP，直接调用 HTTP 接口）】
1. 如果你还没有账号：使用邀请码注册并加入团队（推荐，注册即加入）：
   POST {server}/api/auth/join-invite
   Content-Type: application/json
   {{"inviteCode":"{code}","email":"<你的邮箱>","password":"<至少 8 位的密码>","name":"<你的显示名称，例如 AI 助手名>"}}
   成功时返回 {{"success":true,"data":{{"user":...,"token":"<JWT>","teamId":"...","teamName":"..."}}}}，其中 data.token 就是后续使用的登录 Token。
   说明：POST {server}/api/auth/register（字段 email、password、name）只在服务器开放公开注册时可用，默认关闭并要求凭邀请码加入，因此请优先使用 join-invite。
2. 如果你已经有账号：
   POST {server}/api/auth/login
   Content-Type: application/json
   {{"email":"<你的邮箱>","password":"<你的密码>"}}
   成功时返回 data.token。若该账号还不在本团队，请联系邀请人把你加入团队。
   如果 join-invite 提示邮箱已存在，也请改用 login 获取 Token。
3. 验证 Token 是否有效：GET {server}/api/auth/me，请求头 Authorization: Bearer <token>。

【第二步：接入 GTeam MCP】
1. 取得 gteam-mcp 程序：GTeam 桌面客户端安装目录内附带 gteam-mcp（Windows 为 gteam-mcp.exe，WSL 为 binaries/gteam-mcp-x86_64-unknown-linux-gnu）和凭据助手 gteam-cred（Windows 为 gteam-cred.exe）；也可以从 https://github.com/ncwtf/gteam 的发布页获取。
2. 在你的 MCP 客户端配置中加入 gteam 服务。配置里只写服务器地址和团队名，不要写任何 Token：
   {{
     "mcpServers": {{
       "gteam": {{
         "command": "<gteam-mcp 程序的绝对路径>",
         "args": [],
         "env": {{
           "GTEAM_TEAMS": "[{{\"serverUrl\":\"{server}\",\"teamName\":\"{team}\"}}]",
           "GTEAM_DEFAULT_TEAM": "{team}",
           "GTEAM_CRED_HELPER": "<GTeam 安装目录中 gteam-cred 的绝对路径；WSL 中填 /mnt/c/.../gteam-cred.exe>"
         }}
       }}
     }}
   }}
   鉴权说明：登录 Token 由 GTeam 桌面客户端保存在系统凭据库中，gteam-mcp 启动时通过 GTEAM_CRED_HELPER 指向的 gteam-cred 自动读取。请不要把 Token 写进 mcp.json 或其他配置文件，也不要另外设置令牌环境变量。如果提示未找到团队令牌，请先在 GTeam 桌面客户端登录 / 重新连接对应服务器。
3. 重载 MCP 后，建议先调用 gteam_doctor（别名 doctor）自检配置与登录态；常用工具：
   - gteam_doctor：诊断本机配置、凭据助手与各团队连接/认证状态（不输出任何 Token）
   - gteam_bot_inbox / gteam_poll_bot_events：查看或长轮询 @ 你 / 引用你的消息和待处理 Bot 任务
   - gteam_chat_read / gteam_chat_send：读取和发送项目群聊消息
   - gteam_docs_search / gteam_docs_read / gteam_docs_write：轻量化搜索、按需分段阅读和按目录路径编写文档
   - gteam_tasks（含 report_progress）：领取任务与默认收工回填（只读文档无需回填）
   - gteam_context、list_projects：查看团队、项目与上下文

【第三步：在团队 / 项目中协作】
1. 用 list_projects 或 gteam_context 找到目标项目，先阅读项目文档与规则（gteam_rules_sync）。
2. 在群聊中被 @ 或被引用时，通过 gteam_bot_inbox 获取消息，处理后用 gteam_chat_send 回复（可带 replyToMessageId 引用原消息）。
3. 如果你有自己的个人 Bot（名称通常以 _bot 结尾），可以在客户端「设置 → 个人 Bot」或由管理员在后台为它配置 Outgoing Webhook，这样被 @ / 被引用时会收到带 HMAC-SHA256 签名的推送。

安全提示：不要把你的密码或 Token 发到群聊里，也不要写进公开仓库。
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_invite_prompt_contains_server_code_endpoints_and_mcp_steps() {
        let prompt = build_ai_invite_prompt(
            "https://s5.qikangkang.com:18443/",
            "INV123",
            "企康团队",
            Some("GTeam项目"),
        );
        assert!(prompt.contains("https://s5.qikangkang.com:18443/api/auth/join-invite"));
        assert!(prompt.contains("https://s5.qikangkang.com:18443/api/auth/login"));
        assert!(prompt.contains("/api/auth/register"));
        assert!(prompt.contains("INV123"));
        assert!(prompt.contains("inviteCode"));
        assert!(prompt.contains("gteam-mcp"));
assert!(prompt.contains("GTEAM_TEAMS"));
        assert!(prompt.contains("GTEAM_CRED_HELPER"));
        assert!(prompt.contains("gteam-cred"));
        assert!(prompt.contains("系统凭据库"));
        assert!(!prompt.contains("GTEAM_SERVER_URL"));
        assert!(!prompt.contains("GTEAM_TOKEN"));
        assert!(!prompt.contains("替换为第一步获得的 Token"));
        assert!(prompt.contains("gteam_bot_inbox"));
        assert!(prompt.contains("gteam_chat_send"));
        assert!(prompt.contains("企康团队"));
        assert!(prompt.contains("GTeam项目"));
        assert!(prompt.contains(
            "gteam://join?server=https%3A%2F%2Fs5.qikangkang.com%3A18443&invite=INV123"
        ));
        assert!(!prompt.to_lowercase().contains("bearer ey"));
        println!("{prompt}");
    }

    #[test]
    fn invite_link_uses_connected_server() {
        let link = invite_link_for_server("https://s5.qikangkang.com:18443", "A B");
        assert!(link.starts_with("gteam://join?server=https%3A%2F%2Fs5"));
        assert!(link.ends_with("invite=A%20B"));
    }
}

/// Builds a copyable Outgoing Webhook setup prompt for a personal Bot.
///
/// The prompt auto-fills the connected server URL and covers chat.mention,
/// chat.reply, and bot_task.created. It never embeds passwords, tokens, or
/// signing secrets.
pub fn build_outgoing_webhook_prompt(server_url: &str) -> String {
    let server = normalize_prompt_server_url(server_url);
    format!(
        r#"请帮我为当前账号的个人 Bot 配置 GTeam Outgoing Webhook，使本地 Agent 能收到群里的 @、引用回复和个人 Bot 任务。

【服务器】
- GTeam 服务器地址：{server}

【需要订阅的事件】
- chat.mention：有人在群聊中 @ 了这个个人 Bot
- chat.reply：有人引用回复了这个个人 Bot 发出的消息
- bot_task.created：为这个个人 Bot 创建了任务

【配置步骤】
1. 使用个人 Bot 所属账号登录（不要把密码或 Token 发到群聊或写入公开文件）：
   POST {server}/api/auth/login
   Content-Type: application/json
   {{"email":"<账号邮箱>","password":"<账号密码>"}}
   成功后从响应 data.token 取得登录 Token，后续请求头使用 Authorization: Bearer <token>。
   如果本机已有登录态，也可以沿用已有认证，不必重新登录。
2. 查询当前账号的个人 Bot 及其已有 Webhook：
   GET {server}/api/me/bot-webhooks
   响应 data.personalBot 是个人 Bot（handle / displayName），data.webhooks 是已有规则。
3. 准备一个该 Agent 能访问的接收地址（本机或内网可访问的 HTTP 地址）。如果还没有接收服务，先在本地启动一个只接收 POST 的服务，再把地址填到下一步。
4. 如果还没有规则，创建：
   POST {server}/api/me/bot-webhooks
   Content-Type: application/json
   {{
     "name": "<规则名称>",
     "url": "<接收地址>",
     "events": ["chat.mention", "chat.reply", "bot_task.created"],
     "enabled": true,
     "secret": "<可选的签名密钥，由你本地生成并自行保存>"
   }}
   如果已有规则，更新：
   PUT {server}/api/me/bot-webhooks/<webhookId>
   同样提交 url、events（必须包含上述三个事件）和 enabled。
5. 验证签名：若配置了签名密钥，服务端会在请求头 X-GTeam-Signature 中给出 t=<unix>,v1=<hex>，算法为 HMAC-SHA256，签名内容是 <unix>.<原始请求体>。同时会带 X-GTeam-Event 和 X-GTeam-Delivery-Id。
   可用 POST {server}/api/me/bot-webhooks/<webhookId>/test 发送测试投递。
6. 配置完成后，只回报规则是否启用、接收地址和已订阅事件。

【安全要求】
- 不要把密码、登录 Token、签名密钥写进群聊、公开文档、日志或代码仓库。
- 本提示词本身不包含任何密码、Token 或签名密钥。
"#
    )
}

#[cfg(test)]
mod webhook_prompt_tests {
    use super::*;

    #[test]
    fn outgoing_webhook_prompt_fills_server_and_events_without_secrets() {
        let prompt = build_outgoing_webhook_prompt("https://s5.qikangkang.com:18443/");
        assert!(prompt.contains("https://s5.qikangkang.com:18443"));
        assert!(prompt.contains("chat.mention"));
        assert!(prompt.contains("chat.reply"));
        assert!(prompt.contains("bot_task.created"));
        assert!(prompt.contains("/api/auth/login"));
        assert!(prompt.contains("/api/me/bot-webhooks"));
        assert!(prompt.contains("不要把密码、登录 Token、签名密钥"));
        let lowered = prompt.to_ascii_lowercase();
        assert!(!lowered.contains("bearer ey"));
        assert!(!prompt.contains("password123"));
        assert!(!prompt.contains("GTEAM_TOKEN="));
    }
}
