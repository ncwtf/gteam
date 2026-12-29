(() => {
  'use strict';

  const TOKEN_KEY = 'gteam_admin_token';
  const USER_EMAIL_KEY = 'gteam_admin_email';

  const state = {
    token: sessionStorage.getItem(TOKEN_KEY) || '',
    userEmail: sessionStorage.getItem(USER_EMAIL_KEY) || '',
    activeTab: 'status',
    resetTarget: null,
    editingProject: null,
    adminTeams: [],
    editingWebhook: null,
    webhookUsers: [],
    webhookPersonalBots: [],
    webhookProjects: [],
    deleteTarget: null,
    deleteBusy: false
  };

  const els = {
    loginView: document.getElementById('login-view'),
    appView: document.getElementById('app-view'),
    loginForm: document.getElementById('login-form'),
    loginEmail: document.getElementById('login-email'),
    loginPassword: document.getElementById('login-password'),
    loginSubmit: document.getElementById('login-submit'),
    loginError: document.getElementById('login-error'),
    currentUserEmail: document.getElementById('current-user-email'),
    refreshAllBtn: document.getElementById('refresh-all-btn'),
    logoutBtn: document.getElementById('logout-btn'),
    globalAlert: document.getElementById('global-alert'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    tabPanels: {
      status: document.getElementById('tab-status'),
      settings: document.getElementById('tab-settings'),
      users: document.getElementById('tab-users'),
      invites: document.getElementById('tab-invites'),
      projects: document.getElementById('tab-projects'),
      webhooks: document.getElementById('tab-webhooks'),
      'mcp-events': document.getElementById('tab-mcp-events')
    },
    webhooksTotalBadge: document.getElementById('webhooks-total-badge'),
    webhooksTbody: document.getElementById('webhooks-tbody'),
    reloadMcpEventsBtn: document.getElementById('reload-mcp-events-btn'),
    mcpHttpsWarning: document.getElementById('mcp-https-warning'),
    mcpRemoteUrl: document.getElementById('mcp-remote-url'),
    copyMcpUrlBtn: document.getElementById('copy-mcp-url-btn'),
    mcpSubsTotalBadge: document.getElementById('mcp-subs-total-badge'),
    mcpTokensBadge: document.getElementById('mcp-tokens-badge'),
    mcpSubsTbody: document.getElementById('mcp-subs-tbody'),
    mcpDeliveriesTbody: document.getElementById('mcp-deliveries-tbody'),
    openCreateWebhookBtn: document.getElementById('open-create-webhook-btn'),
    reloadWebhooksBtn: document.getElementById('reload-webhooks-btn'),
    webhookModalBackdrop: document.getElementById('webhook-modal-backdrop'),
    webhookModalTitle: document.getElementById('webhook-modal-title'),
    webhookModalClose: document.getElementById('webhook-modal-close'),
    webhookModalCancel: document.getElementById('webhook-modal-cancel'),
    webhookModalError: document.getElementById('webhook-modal-error'),
    webhookModalForm: document.getElementById('webhook-modal-form'),
    webhookNameInput: document.getElementById('webhook-name-input'),
    webhookTargetType: document.getElementById('webhook-target-type'),
    webhookUserField: document.getElementById('webhook-user-field'),
    webhookUserSelect: document.getElementById('webhook-user-select'),
    webhookBotField: document.getElementById('webhook-bot-field'),
    webhookBotSelect: document.getElementById('webhook-bot-select'),
    webhookProjectSelect: document.getElementById('webhook-project-select'),
    webhookUrlInput: document.getElementById('webhook-url-input'),
    webhookEventMention: document.getElementById('webhook-event-mention'),
    webhookEventReply: document.getElementById('webhook-event-reply'),
    webhookEventBotTask: document.getElementById('webhook-event-bot-task'),
    webhookSecretBadge: document.getElementById('webhook-secret-badge'),
    webhookSecretInput: document.getElementById('webhook-secret-input'),
    webhookClearSecretWrap: document.getElementById('webhook-clear-secret-wrap'),
    webhookClearSecret: document.getElementById('webhook-clear-secret'),
    webhookEnabledCheckbox: document.getElementById('webhook-enabled-checkbox'),
    webhookModalSubmit: document.getElementById('webhook-modal-submit'),
    projectsTotalBadge: document.getElementById('projects-total-badge'),
    projectsTbody: document.getElementById('projects-tbody'),
    openCreateProjectBtn: document.getElementById('open-create-project-btn'),
    reloadProjectsBtn: document.getElementById('reload-projects-btn'),
    projectModalBackdrop: document.getElementById('project-modal-backdrop'),
    projectModalTitle: document.getElementById('project-modal-title'),
    projectModalClose: document.getElementById('project-modal-close'),
    projectModalCancel: document.getElementById('project-modal-cancel'),
    projectModalError: document.getElementById('project-modal-error'),
    projectModalForm: document.getElementById('project-modal-form'),
    projectTeamField: document.getElementById('project-team-field'),
    projectTeamSelect: document.getElementById('project-team-select'),
    projectNameInput: document.getElementById('project-name-input'),
    projectDescInput: document.getElementById('project-desc-input'),
    projectColorPicker: document.getElementById('project-color-picker'),
    projectColorInput: document.getElementById('project-color-input'),
    projectColorClear: document.getElementById('project-color-clear'),
    projectColorSwatches: document.getElementById('project-color-swatches'),
    projectModalSubmit: document.getElementById('project-modal-submit'),
    statusCards: document.getElementById('status-cards'),
    statusMeta: document.getElementById('status-meta'),
    reloadStatusBtn: document.getElementById('reload-status-btn'),
    settingsForm: document.getElementById('settings-form'),
    smtpSourceBadge: document.getElementById('smtp-source-badge'),
    smtpHost: document.getElementById('smtp-host'),
    smtpPort: document.getElementById('smtp-port'),
    smtpUser: document.getElementById('smtp-user'),
    smtpPass: document.getElementById('smtp-pass'),
    smtpClearPassWrap: document.getElementById('smtp-clear-pass-wrap'),
    smtpClearPass: document.getElementById('smtp-clear-pass'),
    smtpFrom: document.getElementById('smtp-from'),
    smtpSecure: document.getElementById('smtp-secure'),
    generalPublicUrl: document.getElementById('general-public-url'),
    generalResetTtl: document.getElementById('general-reset-ttl'),
    generalAllowReg: document.getElementById('general-allow-reg'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    smtpTestForm: document.getElementById('smtp-test-form'),
    smtpTestTo: document.getElementById('smtp-test-to'),
    smtpTestBtn: document.getElementById('smtp-test-btn'),
    aiSourceBadge: document.getElementById('ai-source-badge'),
    aiBaseUrl: document.getElementById('ai-base-url'),
    aiModel: document.getElementById('ai-model'),
    aiMaxTokens: document.getElementById('ai-max-tokens'),
    aiApiKey: document.getElementById('ai-api-key'),
    aiClearKeyWrap: document.getElementById('ai-clear-key-wrap'),
    aiClearKey: document.getElementById('ai-clear-key'),
    aiTestForm: document.getElementById('ai-test-form'),
    aiTestBtn: document.getElementById('ai-test-btn'),
    aiTestResult: document.getElementById('ai-test-result'),
    usersTotalBadge: document.getElementById('users-total-badge'),
    userSearchForm: document.getElementById('user-search-form'),
    userSearchInput: document.getElementById('user-search-input'),
    usersTbody: document.getElementById('users-tbody'),
    inviteCreateForm: document.getElementById('invite-create-form'),
    inviteTeamSelect: document.getElementById('invite-team-select'),
    inviteExpiresDays: document.getElementById('invite-expires-days'),
    inviteMaxUses: document.getElementById('invite-max-uses'),
    inviteCreateBtn: document.getElementById('invite-create-btn'),
    invitesTotalBadge: document.getElementById('invites-total-badge'),
    reloadInvitesBtn: document.getElementById('reload-invites-btn'),
    invitesTbody: document.getElementById('invites-tbody'),
    openCreateUserBtn: document.getElementById('open-create-user-btn'),
    createUserBackdrop: document.getElementById('create-user-backdrop'),
    createUserClose: document.getElementById('create-user-close'),
    createUserError: document.getElementById('create-user-error'),
    createUserForm: document.getElementById('create-user-form'),
    createUserEmail: document.getElementById('create-user-email'),
    createUserName: document.getElementById('create-user-name'),
    createUserPassword: document.getElementById('create-user-password'),
    createUserTeam: document.getElementById('create-user-team'),
    createUserRole: document.getElementById('create-user-role'),
    createUserIsAdmin: document.getElementById('create-user-is-admin'),
    createUserCancel: document.getElementById('create-user-cancel'),
    createUserSubmit: document.getElementById('create-user-submit'),
    createUserResult: document.getElementById('create-user-result'),
    createUserTempPassword: document.getElementById('create-user-temp-password'),
    createUserCopyBtn: document.getElementById('create-user-copy-btn'),
    createUserDoneBtn: document.getElementById('create-user-done-btn'),
    deleteUserBackdrop: document.getElementById('delete-user-backdrop'),
    deleteUserTarget: document.getElementById('delete-user-target'),
    deleteUserError: document.getElementById('delete-user-error'),
    deleteUserForm: document.getElementById('delete-user-form'),
    deleteUserAck: document.getElementById('delete-user-ack'),
    deleteUserClose: document.getElementById('delete-user-close'),
    deleteUserCancel: document.getElementById('delete-user-cancel'),
    deleteUserSubmit: document.getElementById('delete-user-submit'),
    resetBackdrop: document.getElementById('reset-modal-backdrop'),
    resetTitle: document.getElementById('reset-modal-title'),
    resetClose: document.getElementById('reset-modal-close'),
    resetError: document.getElementById('reset-modal-error'),
    resetForm: document.getElementById('reset-modal-form'),
    resetDesc: document.getElementById('reset-modal-desc'),
    resetNewPassword: document.getElementById('reset-new-password'),
    resetCancel: document.getElementById('reset-modal-cancel'),
    resetSubmit: document.getElementById('reset-modal-submit'),
    resetResult: document.getElementById('reset-modal-result'),
    resetTempPassword: document.getElementById('reset-temp-password'),
    resetCopyBtn: document.getElementById('reset-copy-btn'),
    resetDoneBtn: document.getElementById('reset-done-btn')
  };

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function showGlobalAlert(message, type) {
    if (!message) {
      els.globalAlert.classList.add('hidden');
      els.globalAlert.textContent = '';
      return;
    }
    els.globalAlert.textContent = message;
    els.globalAlert.className = 'alert ' + (type === 'error' ? 'alert-error' : 'alert-success');
  }

  function showLoginError(message) {
    if (!message) {
      els.loginError.classList.add('hidden');
      els.loginError.textContent = '';
      return;
    }
    els.loginError.textContent = message;
    els.loginError.classList.remove('hidden');
  }

  function setSession(token, email) {
    state.token = token || '';
    state.userEmail = email || '';
    if (state.token) {
      sessionStorage.setItem(TOKEN_KEY, state.token);
      sessionStorage.setItem(USER_EMAIL_KEY, state.userEmail);
    } else {
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(USER_EMAIL_KEY);
    }
  }

  function showLoginView(errorMessage) {
    els.appView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    showGlobalAlert('', 'success');
    showLoginError(errorMessage || '');
  }

  function showAppView() {
    els.loginView.classList.add('hidden');
    els.appView.classList.remove('hidden');
    els.currentUserEmail.textContent = state.userEmail || '管理员';
  }

  async function apiRequest(path, options) {
    const opts = options || {};
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (state.token) {
      headers.Authorization = 'Bearer ' + state.token;
    }
    const response = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status === 401 || response.status === 403) {
      const msg = (payload && payload.error) || (response.status === 403 ? '无权访问管理后台' : '登录状态已失效，请重新登录');
      if (!opts.skipAuthRedirect) {
        setSession('', '');
        showLoginView(msg);
      }
      const err = new Error(msg);
      err.status = response.status;
      throw err;
    }
    if (!response.ok || (payload && payload.success === false)) {
      const err = new Error((payload && payload.error) || ('请求失败（HTTP ' + response.status + '）'));
      err.status = response.status;
      throw err;
    }
    return payload && payload.data !== undefined ? payload.data : payload;
  }

  function formatDateTime(value) {
    if (!value) return '-';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  }

  function smtpSourceLabel(source) {
    if (source === 'db') return '数据库配置生效';
    if (source === 'env') return '环境变量回退生效';
    return '未配置';
  }

  function renderStatus(data) {
    clearNode(els.statusCards);
    const counts = data.counts || {};
    const cards = [
      {
        label: '服务状态',
        value: data.status === 'ok' ? '正常' : '降级',
        sub: '版本 ' + (data.version || '-') + (data.commit ? ' (' + String(data.commit).slice(0, 7) + ')' : '')
      },
      {
        label: '数据库连通',
        value: data.db === 'ok' ? '正常' : '异常',
        sub: data.db === 'ok' ? ('延迟 ' + (data.dbLatencyMs ?? '-') + ' ms') : (data.error || '连接失败')
      },
      {
        label: '在线连接',
        value: String(data.wsConnections ?? 0),
        sub: 'WebSocket 实时连接'
      },
      {
        label: '团队 / 用户 / 文档',
        value: [counts.teams ?? 0, counts.users ?? 0, counts.documents ?? 0].join(' / '),
        sub: '当前实例总量'
      },
      {
        label: 'SMTP 发信状态',
        value: data.smtpConfigured ? '已就绪' : '未配置',
        sub: smtpSourceLabel(data.smtpSource)
      }
    ];
    cards.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'stat-card';
      if (['正常', '已就绪'].includes(item.value)) card.dataset.health = 'good';
      if (['降级', '异常'].includes(item.value)) card.dataset.health = 'bad';
      if (item.value === '未配置') card.dataset.health = 'pending';
      const label = document.createElement('div');
      label.className = 'stat-label';
      label.textContent = item.label;
      const value = document.createElement('div');
      value.className = 'stat-value';
      value.textContent = item.value;
      const sub = document.createElement('div');
      sub.className = 'stat-sub';
      sub.textContent = item.sub;
      card.appendChild(label);
      card.appendChild(value);
      card.appendChild(sub);
      els.statusCards.appendChild(card);
    });

    clearNode(els.statusMeta);
    const metaEntries = [
      ['探测时间', formatDateTime(data.timestamp)],
      ['服务端版本', String(data.version || '-')],
      ['Git Commit', String(data.commit || '-')],
      ['SMTP 配置来源', smtpSourceLabel(data.smtpSource)]
    ];
    metaEntries.forEach(([k, v]) => {
      const wrap = document.createElement('div');
      wrap.className = 'meta-item';
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      wrap.appendChild(dt);
      wrap.appendChild(dd);
      els.statusMeta.appendChild(wrap);
    });
  }

  function renderSettings(data) {
    const smtp = data.smtp || {};
    const general = data.general || {};
    const ai = data.ai || {};
    els.smtpHost.value = smtp.host || '';
    els.smtpPort.value = smtp.port ? String(smtp.port) : '';
    els.smtpUser.value = smtp.user || '';
    els.smtpPass.value = '';
    els.smtpPass.placeholder = smtp.hasPassword ? '已配置（留空保留原密码）' : '未配置，输入 SMTP 密码或授权码';
    els.smtpClearPass.checked = false;
    if (smtp.hasPassword) {
      els.smtpClearPassWrap.classList.remove('hidden');
    } else {
      els.smtpClearPassWrap.classList.add('hidden');
    }
    els.smtpFrom.value = smtp.from || '';
    els.smtpSecure.checked = Boolean(smtp.secure);

    els.smtpSourceBadge.textContent = smtpSourceLabel(smtp.source);
    els.smtpSourceBadge.className = 'badge ' + (smtp.source === 'none' ? 'badge-warn' : 'badge-ok');

    els.generalPublicUrl.value = general.publicBaseUrl || '';
    els.generalResetTtl.value = String(general.resetCodeTtlMinutes ?? 10);
    els.generalAllowReg.checked = Boolean(general.allowPublicRegistration);

    els.aiBaseUrl.value = ai.baseUrl || '';
    els.aiModel.value = ai.model || '';
    els.aiMaxTokens.value = ai.maxTokens ? String(ai.maxTokens) : '4096';
    els.aiApiKey.value = '';
    els.aiApiKey.placeholder = ai.hasApiKey ? '已配置（留空保留原密钥）' : '未配置，输入 OpenAI 兼容 API Key';
    els.aiClearKey.checked = false;
    if (ai.hasApiKey) {
      els.aiClearKeyWrap.classList.remove('hidden');
    } else {
      els.aiClearKeyWrap.classList.add('hidden');
    }
    els.aiSourceBadge.textContent = smtpSourceLabel(ai.source);
    els.aiSourceBadge.className = 'badge ' + (!ai.source || ai.source === 'none' ? 'badge-warn' : 'badge-ok');
  }

  function renderUsers(data) {
    const users = Array.isArray(data.users) ? data.users : [];
    els.usersTotalBadge.textContent = String(data.total ?? users.length);
    clearNode(els.usersTbody);

    if (users.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = '没有匹配的用户记录。';
      tr.appendChild(td);
      els.usersTbody.appendChild(tr);
      return;
    }

    users.forEach((user) => {
      const tr = document.createElement('tr');

      const nameTd = document.createElement('td');
      const userCell = document.createElement('div');
      userCell.className = 'user-cell';
      const initial = (user.name || user.email || '?').trim().slice(0, 1).toUpperCase();
      const avatarFallback = document.createElement('span');
      avatarFallback.className = 'user-avatar';
      avatarFallback.textContent = initial;
      userCell.appendChild(avatarFallback);
      if (user.avatarUrl && state.token) {
        fetch(user.avatarUrl, { headers: { Authorization: 'Bearer ' + state.token } })
          .then((r) => (r.ok ? r.blob() : null))
          .then((blob) => {
            if (!blob || !avatarFallback.parentNode) return;
            const img = document.createElement('img');
            img.className = 'user-avatar';
            img.alt = user.name || 'avatar';
            img.src = URL.createObjectURL(blob);
            avatarFallback.parentNode.replaceChild(img, avatarFallback);
          })
          .catch(() => {});
      }
      const nameSpan = document.createElement('span');
      nameSpan.textContent = user.name || '-';
      userCell.appendChild(nameSpan);
      nameTd.appendChild(userCell);
      tr.appendChild(nameTd);

      const emailTd = document.createElement('td');
      emailTd.textContent = user.email || '-';
      tr.appendChild(emailTd);

      const roleTd = document.createElement('td');
      const roleTags = document.createElement('div');
      roleTags.className = 'tag-list';
      if (user.kind !== 'human') {
        const aiTag = document.createElement('span');
        aiTag.className = 'badge';
        aiTag.textContent = 'AI';
        roleTags.appendChild(aiTag);
      } else {
        const humanTag = document.createElement('span');
        humanTag.className = 'badge';
        humanTag.textContent = '人员';
        roleTags.appendChild(humanTag);
      }
      if (user.isOwner) {
        const ownerTag = document.createElement('span');
        ownerTag.className = 'badge badge-primary';
        ownerTag.textContent = '所有者';
        roleTags.appendChild(ownerTag);
      } else if (user.isAdmin) {
        const adminTag = document.createElement('span');
        adminTag.className = 'badge badge-ok';
        adminTag.textContent = '管理员';
        roleTags.appendChild(adminTag);
      }
      roleTd.appendChild(roleTags);
      tr.appendChild(roleTd);

      const teamsTd = document.createElement('td');
      const teamNames = Array.isArray(user.teams)
        ? user.teams.map((t) => t.teamName).filter(Boolean)
        : [];
      teamsTd.textContent = teamNames.length > 0 ? teamNames.join('、') : '-';
      tr.appendChild(teamsTd);

      const createdTd = document.createElement('td');
      createdTd.textContent = formatDateTime(user.createdAt);
      tr.appendChild(createdTd);

      const actionTd = document.createElement('td');
      actionTd.className = 'col-action';
      const actions = document.createElement('div');
      actions.className = 'row-actions';
      actionTd.appendChild(actions);
      if (user.canResetPassword) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-secondary btn-sm';
        btn.textContent = '重置密码';
        btn.addEventListener('click', () => openResetModal(user));
        actions.appendChild(btn);
      } else {
        const muted = document.createElement('span');
        muted.className = 'hint';
        muted.textContent = user.kind !== 'human' ? 'AI 成员' : '受保护';
        actions.appendChild(muted);
      }
      const isSelfUser =
        user.isSelf === true ||
        Boolean(state.userEmail && user.email && String(user.email).toLowerCase() === String(state.userEmail).toLowerCase());
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-outline btn-sm';
      delBtn.textContent = '删除';
      const blockedReason = isSelfUser
        ? '不能删除当前登录的管理员账号'
        : user.canDelete === false
          ? user.deleteBlockedReason || '该成员不可删除'
          : '';
      if (blockedReason) {
        delBtn.disabled = true;
        delBtn.title = blockedReason;
        delBtn.setAttribute('aria-label', '删除（' + blockedReason + '）');
      } else {
        delBtn.title = '删除该成员';
        delBtn.addEventListener('click', () => openDeleteUserModal(user));
      }
      if (blockedReason) {
        // disabled 按钮本身不触发 hover，提示挂在外层 span 上
        const wrap = document.createElement('span');
        wrap.title = blockedReason;
        wrap.className = 'disabled-action-wrap';
        wrap.appendChild(delBtn);
        actions.appendChild(wrap);
      } else {
        actions.appendChild(delBtn);
      }
      tr.appendChild(actionTd);

      els.usersTbody.appendChild(tr);
    });
  }

  async function loadStatus() {
    const data = await apiRequest('/api/admin/status');
    renderStatus(data);
  }

  async function loadSettings() {
    const data = await apiRequest('/api/admin/settings');
    renderSettings(data);
  }

  async function loadUsers() {
    const q = els.userSearchInput.value.trim();
    const qs = q ? ('?q=' + encodeURIComponent(q)) : '';
    const data = await apiRequest('/api/admin/users' + qs);
    renderUsers(data);
  }

  function renderInvites(data) {
    const teams = Array.isArray(data.teams) ? data.teams : [];
    const invites = Array.isArray(data.invites) ? data.invites : [];

    const prevTeam = els.inviteTeamSelect.value;
    clearNode(els.inviteTeamSelect);
    teams.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      els.inviteTeamSelect.appendChild(opt);
    });
    if (prevTeam && teams.some((t) => t.id === prevTeam)) {
      els.inviteTeamSelect.value = prevTeam;
    }

    els.invitesTotalBadge.textContent = String(invites.length);
    clearNode(els.invitesTbody);

    if (invites.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.textContent = '暂无邀请码，请在上方生成一个团队邀请码。';
      tr.appendChild(td);
      els.invitesTbody.appendChild(tr);
      return;
    }

    invites.forEach((inv) => {
      const tr = document.createElement('tr');

      const teamTd = document.createElement('td');
      teamTd.textContent = inv.teamName || '-';
      tr.appendChild(teamTd);

      const codeTd = document.createElement('td');
      codeTd.className = 'invite-code-cell';
      codeTd.textContent = inv.code || '-';
      tr.appendChild(codeTd);

      const usesTd = document.createElement('td');
      usesTd.textContent = inv.maxUses != null
        ? String(inv.currentUses || 0) + ' / ' + String(inv.maxUses)
        : String(inv.currentUses || 0) + ' / 不限';
      tr.appendChild(usesTd);

      const statusTd = document.createElement('td');
      const badge = document.createElement('span');
      if (inv.isExpired) {
        badge.className = 'badge badge-warn';
        badge.textContent = '已过期';
      } else if (inv.isExhausted) {
        badge.className = 'badge badge-warn';
        badge.textContent = '已用完';
      } else {
        badge.className = 'badge badge-ok';
        badge.textContent = inv.expiresAt ? ('有效至 ' + formatDateTime(inv.expiresAt)) : '长期有效';
      }
      statusTd.appendChild(badge);
      tr.appendChild(statusTd);

      const creatorTd = document.createElement('td');
      creatorTd.textContent = inv.createdByName || '-';
      tr.appendChild(creatorTd);

      const createdTd = document.createElement('td');
      createdTd.textContent = formatDateTime(inv.createdAt);
      tr.appendChild(createdTd);

      const actionTd = document.createElement('td');
      actionTd.className = 'col-action';
      const group = document.createElement('div');
      group.className = 'action-group';

      const copyCodeBtn = document.createElement('button');
      copyCodeBtn.type = 'button';
      copyCodeBtn.className = 'btn btn-secondary btn-sm';
      copyCodeBtn.textContent = '复制码';
      copyCodeBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(inv.code || '');
          showGlobalAlert('已复制邀请码', 'success');
        } catch {
          showGlobalAlert('复制失败，请手动选中复制', 'error');
        }
      });
      group.appendChild(copyCodeBtn);

      const copyUrlBtn = document.createElement('button');
      copyUrlBtn.type = 'button';
      copyUrlBtn.className = 'btn btn-secondary btn-sm';
      copyUrlBtn.textContent = '复制链接';
      copyUrlBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(inv.inviteUrl || '');
          showGlobalAlert('已复制邀请链接', 'success');
        } catch {
          showGlobalAlert('复制失败，请手动选中复制', 'error');
        }
      });
      group.appendChild(copyUrlBtn);

      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn btn-danger btn-sm';
      revokeBtn.textContent = '撤销';
      revokeBtn.addEventListener('click', async () => {
        if (!window.confirm('确认撤销该邀请码？撤销后新成员将无法使用此邀请码加入。')) return;
        try {
          await apiRequest('/api/admin/invites/' + encodeURIComponent(inv.id), { method: 'DELETE' });
          showGlobalAlert('邀请码已撤销', 'success');
          await loadInvites();
        } catch (err) {
          showGlobalAlert((err && err.message) || '撤销失败', 'error');
        }
      });
      group.appendChild(revokeBtn);

      actionTd.appendChild(group);
      tr.appendChild(actionTd);
      els.invitesTbody.appendChild(tr);
    });
  }

  const PROJECT_COLOR_PRESETS = [
    '#2563EB', '#0891B2', '#059669', '#D97706',
    '#DC2626', '#7C3AED', '#DB2777', '#4F46E5'
  ];

  // 与桌面客户端 apps/desktop-cpui 的 deterministic_project_accent_hex 一致：
  // 对 project.id 的 UTF-8 字节做 FNV-1a 64 位哈希，再对 8 个预设色取模。
  function deterministicProjectAccentHex(projectId) {
    const FNV_PRIME = 0x100000001b3n;
    const MASK64 = 0xffffffffffffffffn;
    let hash = 0xcbf29ce484222325n;
    const bytes = new TextEncoder().encode(String(projectId || ''));
    for (const b of bytes) {
      hash ^= BigInt(b);
      hash = (hash * FNV_PRIME) & MASK64;
    }
    return PROJECT_COLOR_PRESETS[Number(hash % BigInt(PROJECT_COLOR_PRESETS.length))];
  }

  function projectDisplayColor(project) {
    const explicit = project && project.accentColor ? String(project.accentColor).trim().toUpperCase() : '';
    if (/^#[0-9A-F]{6}$/.test(explicit)) return explicit;
    return deterministicProjectAccentHex(project && project.id);
  }

  function renderProjectColorSwatches(selectedHex) {
    if (!els.projectColorSwatches) return;
    els.projectColorSwatches.innerHTML = '';
    const norm = (selectedHex || '').trim().toUpperCase();
    PROJECT_COLOR_PRESETS.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'color-swatch' + (norm === hex ? ' active' : '');
      btn.style.backgroundColor = hex;
      btn.title = hex;
      btn.addEventListener('click', () => {
        els.projectColorInput.value = hex;
        els.projectColorPicker.value = hex;
        renderProjectColorSwatches(hex);
      });
      els.projectColorSwatches.appendChild(btn);
    });
  }

  function openProjectModal(project) {
    state.editingProject = project || null;
    els.projectModalError.classList.add('hidden');
    els.projectModalError.textContent = '';
    els.projectModalTitle.textContent = project ? '编辑项目组' : '新建项目组';
    els.projectTeamField.classList.toggle('hidden', Boolean(project));
    // 编辑态隐藏所属团队：隐藏的 required 控件会阻止表单提交，所以编辑时取消 required 并禁用。
    els.projectTeamSelect.required = !project;
    els.projectTeamSelect.disabled = Boolean(project);
    if (!project) {
      els.projectTeamSelect.innerHTML = '';
      (state.adminTeams || []).forEach((t) => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.name;
        els.projectTeamSelect.appendChild(opt);
      });
    }
    els.projectNameInput.value = project ? (project.name || '') : '';
    els.projectDescInput.value = project ? (project.description || '') : '';
    const color = project && project.accentColor ? String(project.accentColor).toUpperCase() : '';
    els.projectColorInput.value = color;
    els.projectColorPicker.value = /^#[0-9A-F]{6}$/.test(color)
      ? color
      : (project ? deterministicProjectAccentHex(project.id) : PROJECT_COLOR_PRESETS[0]);
    renderProjectColorSwatches(color);
    els.projectModalBackdrop.classList.remove('hidden');
  }

  function closeProjectModal() {
    state.editingProject = null;
    els.projectModalBackdrop.classList.add('hidden');
  }

  function renderProjects(data) {
    const projects = (data && data.projects) || [];
    state.adminTeams = (data && data.teams) || [];
    els.projectsTotalBadge.textContent = String(projects.length);
    els.projectsTbody.innerHTML = '';
    if (projects.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'hint';
      td.textContent = '暂无项目组';
      tr.appendChild(td);
      els.projectsTbody.appendChild(tr);
      return;
    }
    projects.forEach((p) => {
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      const dot = document.createElement('span');
      dot.className = 'project-color-dot';
      dot.style.backgroundColor = projectDisplayColor(p);
      dot.style.marginRight = '8px';
      tdName.appendChild(dot);
      tdName.appendChild(document.createTextNode(p.name || '未命名项目'));
      tr.appendChild(tdName);

      const tdColor = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = 'project-color-pill';
      const pillDot = document.createElement('span');
      pillDot.className = 'project-color-dot';
      pillDot.style.backgroundColor = projectDisplayColor(p);
      pill.appendChild(pillDot);
      pill.appendChild(document.createTextNode(p.accentColor || '默认'));
      tdColor.appendChild(pill);
      tr.appendChild(tdColor);

      const tdTeam = document.createElement('td');
      tdTeam.textContent = p.teamName || '-';
      tr.appendChild(tdTeam);

      const tdDesc = document.createElement('td');
      tdDesc.textContent = p.description || '-';
      tr.appendChild(tdDesc);

      const tdStatus = document.createElement('td');
      tdStatus.textContent = p.archivedAt ? '已归档' : '活跃';
      tr.appendChild(tdStatus);

      const tdAct = document.createElement('td');
      tdAct.className = 'col-action';
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary btn-sm';
      editBtn.textContent = '编辑 / 主题色';
      editBtn.addEventListener('click', () => openProjectModal(p));
      tdAct.appendChild(editBtn);
      tr.appendChild(tdAct);

      els.projectsTbody.appendChild(tr);
    });
  }

  async function loadProjects() {
    const data = await apiRequest('/api/admin/projects');
    renderProjects(data);
  }

  if (els.openCreateProjectBtn) {
    els.openCreateProjectBtn.addEventListener('click', () => openProjectModal(null));
  }
  if (els.reloadProjectsBtn) {
    els.reloadProjectsBtn.addEventListener('click', () => void loadProjects());
  }
  if (els.projectModalClose) els.projectModalClose.addEventListener('click', closeProjectModal);
  if (els.projectModalCancel) els.projectModalCancel.addEventListener('click', closeProjectModal);
  if (els.projectColorPicker) {
    els.projectColorPicker.addEventListener('input', () => {
      const hex = els.projectColorPicker.value.toUpperCase();
      els.projectColorInput.value = hex;
      renderProjectColorSwatches(hex);
    });
  }
  if (els.projectColorInput) {
    els.projectColorInput.addEventListener('input', () => {
      const v = els.projectColorInput.value.trim().toUpperCase();
      if (/^#[0-9A-F]{6}$/.test(v)) els.projectColorPicker.value = v;
      renderProjectColorSwatches(v);
    });
  }
  if (els.projectColorClear) {
    els.projectColorClear.addEventListener('click', () => {
      els.projectColorInput.value = '';
      // 取色器同步显示「默认」实际会用的颜色（编辑态按 project.id 哈希，新建态用首个预设色）。
      const fallback = state.editingProject
        ? deterministicProjectAccentHex(state.editingProject.id)
        : PROJECT_COLOR_PRESETS[0];
      els.projectColorPicker.value = fallback;
      renderProjectColorSwatches('');
    });
  }
  if (els.projectModalForm) {
    els.projectModalForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      els.projectModalError.classList.add('hidden');
      const name = els.projectNameInput.value.trim();
      const description = els.projectDescInput.value.trim();
      const rawColor = els.projectColorInput.value.trim();
      if (rawColor && !/^#[0-9A-Fa-f]{6}$/.test(rawColor)) {
        els.projectModalError.textContent = '主题关键色格式无效，请使用 #RRGGBB，例如 #2563EB';
        els.projectModalError.classList.remove('hidden');
        els.projectColorInput.focus();
        return;
      }
      const accentColor = rawColor ? rawColor.toUpperCase() : null;
      els.projectModalSubmit.disabled = true;
      try {
        if (state.editingProject) {
          await apiRequest('/api/admin/projects/' + encodeURIComponent(state.editingProject.id), {
            method: 'PUT',
            body: { name, description, accentColor }
          });
          showGlobalAlert('项目组已更新', 'success');
        } else {
          await apiRequest('/api/admin/projects', {
            method: 'POST',
            body: { teamId: els.projectTeamSelect.value, name, description, accentColor }
          });
          showGlobalAlert('项目组已创建', 'success');
        }
        closeProjectModal();
        await loadProjects();
      } catch (err) {
        els.projectModalError.textContent = (err && err.message) || '保存失败';
        els.projectModalError.classList.remove('hidden');
      } finally {
        els.projectModalSubmit.disabled = false;
      }
    });
  }

  // ===== Tab 6: Outgoing Webhook 管理 =====
  function webhookEventLabel(ev) {
    if (ev === 'chat.mention' || ev === 'mention') return '@ 提及';
    if (ev === 'chat.reply' || ev === 'reply') return '引用回复';
    if (ev === 'bot_task.created') return '个人 Bot 任务';
    return String(ev || '');
  }

  function syncWebhookTargetFields() {
    const isBot = els.webhookTargetType.value === 'personal_bot';
    els.webhookUserField.classList.toggle('hidden', isBot);
    els.webhookUserSelect.required = !isBot;
    els.webhookUserSelect.disabled = isBot;
    els.webhookBotField.classList.toggle('hidden', !isBot);
    els.webhookBotSelect.required = isBot;
    els.webhookBotSelect.disabled = !isBot;
  }

  function openWebhookModal(webhook) {
    state.editingWebhook = webhook || null;
    els.webhookModalError.classList.add('hidden');
    els.webhookModalError.textContent = '';
    els.webhookModalTitle.textContent = webhook ? '编辑 Outgoing Webhook' : '新建 Outgoing Webhook';

    els.webhookUserSelect.innerHTML = '';
    (state.webhookUsers || []).forEach((u) => {
      const opt = document.createElement('option');
      opt.value = u.id;
      opt.textContent = u.name + (u.email ? ' (' + u.email + ')' : '');
      els.webhookUserSelect.appendChild(opt);
    });

    els.webhookBotSelect.innerHTML = '';
    (state.webhookPersonalBots || []).forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b.handle;
      const ownerPart = b.ownerName ? (' · 主人：' + b.ownerName) : '';
      opt.textContent = '@' + b.handle + (b.displayName && b.displayName !== b.handle ? (' (' + b.displayName + ')') : '') + ownerPart;
      els.webhookBotSelect.appendChild(opt);
    });
    if ((state.webhookPersonalBots || []).length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无可用个人 Bot';
      els.webhookBotSelect.appendChild(opt);
    }

    const isBot = Boolean(webhook && webhook.targetType === 'personal_bot');
    els.webhookTargetType.value = isBot ? 'personal_bot' : 'user';
    if (webhook && webhook.targetUserId) {
      els.webhookUserSelect.value = webhook.targetUserId;
    }
    if (webhook && webhook.targetBotHandle) {
      els.webhookBotSelect.value = webhook.targetBotHandle;
    }
    syncWebhookTargetFields();

    els.webhookProjectSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = '全部项目组';
    els.webhookProjectSelect.appendChild(allOpt);
    (state.webhookProjects || []).forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      els.webhookProjectSelect.appendChild(opt);
    });
    els.webhookProjectSelect.value = (webhook && webhook.projectId) ? webhook.projectId : '';

    els.webhookNameInput.value = webhook ? (webhook.name || '') : '';
    els.webhookUrlInput.value = webhook ? (webhook.url || '') : '';

    const events = (webhook && Array.isArray(webhook.events) && webhook.events.length > 0)
      ? webhook.events
      : (isBot ? ['chat.mention', 'bot_task.created'] : ['chat.mention', 'chat.reply']);
    els.webhookEventMention.checked = events.includes('chat.mention') || events.includes('mention');
    els.webhookEventReply.checked = events.includes('chat.reply') || events.includes('reply');
    els.webhookEventBotTask.checked = events.includes('bot_task.created');

    const hasSecret = Boolean(webhook && webhook.hasSecret);
    els.webhookSecretInput.value = '';
    els.webhookSecretInput.placeholder = hasSecret
      ? ('已配置（' + (webhook.secretMask || '****') + '）；留空保留原密钥，输入新值可轮换')
      : '可选，用于 X-GTeam-Signature HMAC-SHA256 签名';
    els.webhookSecretBadge.textContent = hasSecret
      ? ('已配置 ' + (webhook.secretMask || '****'))
      : '已配置';
    els.webhookSecretBadge.classList.toggle('hidden', !hasSecret);
    els.webhookClearSecretWrap.classList.toggle('hidden', !hasSecret);
    els.webhookClearSecret.checked = false;

    els.webhookEnabledCheckbox.checked = webhook ? Boolean(webhook.enabled) : true;
    els.webhookModalBackdrop.classList.remove('hidden');
  }

  function closeWebhookModal() {
    state.editingWebhook = null;
    els.webhookModalBackdrop.classList.add('hidden');
  }

  async function testWebhook(webhook, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = '推送中...';
    }
    try {
      const result = await apiRequest('/api/admin/webhooks/' + encodeURIComponent(webhook.id) + '/test', {
        method: 'POST'
      });
      if (result && result.ok) {
        const statusPart = result.statusCode ? ('HTTP ' + result.statusCode) : '已送达';
        const dur = typeof result.latencyMs === 'number' ? result.latencyMs : result.durationMs;
        const durPart = typeof dur === 'number' ? ('，耗时 ' + dur + ' ms') : '';
        showGlobalAlert('测试推送成功（' + statusPart + durPart + '）', 'success');
      } else {
        const errPart = (result && result.error) || '远端未返回 2xx';
        const statusPart = result && result.statusCode ? ('HTTP ' + result.statusCode + ' · ') : '';
        showGlobalAlert('测试推送失败：' + statusPart + errPart, 'error');
      }
      await loadWebhooks();
    } catch (err) {
      showGlobalAlert('测试推送失败：' + ((err && err.message) || '未知错误'), 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '测试推送';
      }
    }
  }

  async function toggleWebhookEnabled(webhook, btn) {
    if (btn) btn.disabled = true;
    try {
      await apiRequest('/api/admin/webhooks/' + encodeURIComponent(webhook.id), {
        method: 'PUT',
        body: { enabled: !webhook.enabled }
      });
      showGlobalAlert(webhook.enabled ? '已停用该 Webhook' : '已启用该 Webhook', 'success');
      await loadWebhooks();
    } catch (err) {
      showGlobalAlert((err && err.message) || '切换状态失败', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function deleteWebhook(webhook, btn) {
    const label = webhook.name || webhook.url;
    if (!window.confirm('确认删除 Outgoing Webhook「' + label + '」吗？')) return;
    if (btn) btn.disabled = true;
    try {
      await apiRequest('/api/admin/webhooks/' + encodeURIComponent(webhook.id), {
        method: 'DELETE'
      });
      showGlobalAlert('Webhook 已删除', 'success');
      await loadWebhooks();
    } catch (err) {
      showGlobalAlert((err && err.message) || '删除失败', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderWebhooks(data) {
    const webhooks = (data && data.webhooks) || [];
    state.webhookUsers = (data && data.users) || [];
    state.webhookPersonalBots = (data && data.personalBots) || [];
    state.webhookProjects = (data && data.projects) || [];
    els.webhooksTotalBadge.textContent = String(webhooks.length);
    els.webhooksTbody.innerHTML = '';

    if (webhooks.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'hint';
      td.textContent = '暂未配置 Outgoing Webhook';
      tr.appendChild(td);
      els.webhooksTbody.appendChild(tr);
      return;
    }

    webhooks.forEach((w) => {
      const tr = document.createElement('tr');

      // 1. 规则名 & URL
      const tdRule = document.createElement('td');
      const titleEl = document.createElement('div');
      titleEl.textContent = w.name || '未命名规则';
      const urlEl = document.createElement('div');
      urlEl.className = 'webhook-url';
      urlEl.textContent = w.url || '-';
      tdRule.appendChild(titleEl);
      tdRule.appendChild(urlEl);
      tr.appendChild(tdRule);

      // 2. 绑定对象（普通账号 / 个人 Bot）
      const tdTarget = document.createElement('td');
      const isBot = w.targetType === 'personal_bot';
      const typeBadge = document.createElement('span');
      typeBadge.className = 'badge ' + (isBot ? 'badge-info' : '');
      typeBadge.textContent = isBot ? '个人 Bot' : '账号';
      typeBadge.style.marginRight = '6px';
      const targetRow = document.createElement('div');
      targetRow.appendChild(typeBadge);
      targetRow.appendChild(document.createTextNode(
        isBot
          ? ('@' + (w.targetBotHandle || w.targetUserName || '-'))
          : (w.targetUserName || w.targetUserEmail || '-')
      ));
      tdTarget.appendChild(targetRow);
      if (isBot && w.targetUserName) {
        const ownerEl = document.createElement('div');
        ownerEl.className = 'webhook-meta';
        ownerEl.textContent = '主人：' + w.targetUserName;
        tdTarget.appendChild(ownerEl);
      } else if (!isBot && w.targetUserEmail) {
        const emailEl = document.createElement('div');
        emailEl.className = 'webhook-meta';
        emailEl.textContent = w.targetUserEmail;
        tdTarget.appendChild(emailEl);
      }
      tr.appendChild(tdTarget);

      // 3. 项目范围
      const tdProj = document.createElement('td');
      tdProj.textContent = w.projectId ? (w.projectName || '指定项目') : '全部项目组';
      tr.appendChild(tdProj);

      // 4. 订阅事件
      const tdEvents = document.createElement('td');
      const evList = Array.isArray(w.events) ? w.events : [];
      tdEvents.textContent = evList.length > 0 ? evList.map(webhookEventLabel).join(' / ') : '-';
      tr.appendChild(tdEvents);

      // 5. 状态与密钥
      const tdStatus = document.createElement('td');
      const statusBadge = document.createElement('span');
      statusBadge.className = 'badge ' + (w.enabled ? 'badge-ok' : 'badge-warn');
      statusBadge.textContent = w.enabled ? '已启用' : '已停用';
      tdStatus.appendChild(statusBadge);
      const secMeta = document.createElement('div');
      secMeta.className = 'webhook-meta';
      secMeta.textContent = w.hasSecret
        ? ('HMAC 签名：已配置（' + (w.secretMask || '****') + '）')
        : 'HMAC 签名：未设密钥';
      tdStatus.appendChild(secMeta);
      tr.appendChild(tdStatus);

      // 6. 最近投递
      const tdDelivery = document.createElement('td');
      const deliveredAt = w.lastDeliveredAt || w.lastDeliveryAt;
      const statusCode = w.lastStatusCode !== undefined ? w.lastStatusCode : w.lastDeliveryStatus;
      const latencyMs = w.lastLatencyMs !== undefined ? w.lastLatencyMs : w.lastDeliveryDurationMs;
      const lastError = w.lastError !== undefined ? w.lastError : w.lastDeliveryError;

      if (!deliveredAt) {
        const noneEl = document.createElement('span');
        noneEl.className = 'hint';
        noneEl.textContent = '尚未投递';
        tdDelivery.appendChild(noneEl);
      } else {
        const ok = !lastError && statusCode >= 200 && statusCode < 300;
        const line1 = document.createElement('div');
        line1.className = ok ? 'webhook-delivery-ok' : 'webhook-delivery-err';
        const statusText = statusCode ? ('HTTP ' + statusCode) : '请求失败';
        const durText = typeof latencyMs === 'number' ? (' · ' + latencyMs + ' ms') : '';
        line1.textContent = statusText + durText;
        tdDelivery.appendChild(line1);

        const timeEl = document.createElement('div');
        timeEl.className = 'webhook-meta';
        timeEl.textContent = formatDateTime(deliveredAt);
        tdDelivery.appendChild(timeEl);

        if (lastError) {
          const errEl = document.createElement('div');
          errEl.className = 'webhook-meta webhook-delivery-err';
          errEl.textContent = String(lastError).slice(0, 80);
          errEl.title = String(lastError);
          tdDelivery.appendChild(errEl);
        }
      }
      tr.appendChild(tdDelivery);

      // 7. 操作
      const tdAct = document.createElement('td');
      tdAct.className = 'col-action';
      const group = document.createElement('div');
      group.className = 'action-group';

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn btn-secondary btn-sm';
      testBtn.textContent = '测试推送';
      testBtn.addEventListener('click', () => void testWebhook(w, testBtn));
      group.appendChild(testBtn);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary btn-sm';
      editBtn.textContent = '编辑';
      editBtn.addEventListener('click', () => openWebhookModal(w));
      group.appendChild(editBtn);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-secondary btn-sm';
      toggleBtn.textContent = w.enabled ? '停用' : '启用';
      toggleBtn.addEventListener('click', () => void toggleWebhookEnabled(w, toggleBtn));
      group.appendChild(toggleBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => void deleteWebhook(w, delBtn));
      group.appendChild(delBtn);

      tdAct.appendChild(group);
      tr.appendChild(tdAct);

      els.webhooksTbody.appendChild(tr);
    });
  }

  async function loadWebhooks() {
    const data = await apiRequest('/api/admin/webhooks');
    renderWebhooks(data);
  }

  if (els.openCreateWebhookBtn) {
    els.openCreateWebhookBtn.addEventListener('click', () => openWebhookModal(null));
  }
  if (els.reloadWebhooksBtn) {
    els.reloadWebhooksBtn.addEventListener('click', () => void loadWebhooks());
  }
  if (els.webhookModalClose) els.webhookModalClose.addEventListener('click', closeWebhookModal);
  if (els.webhookModalCancel) els.webhookModalCancel.addEventListener('click', closeWebhookModal);
  if (els.webhookTargetType) {
    els.webhookTargetType.addEventListener('change', () => {
      syncWebhookTargetFields();
      if (!state.editingWebhook && els.webhookTargetType.value === 'personal_bot') {
        els.webhookEventBotTask.checked = true;
      }
    });
  }
  if (els.webhookModalForm) {
    els.webhookModalForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      els.webhookModalError.classList.add('hidden');

      const events = [];
      if (els.webhookEventMention.checked) events.push('chat.mention');
      if (els.webhookEventReply.checked) events.push('chat.reply');
      if (els.webhookEventBotTask.checked) events.push('bot_task.created');
      if (events.length === 0) {
        els.webhookModalError.textContent = '请至少选择一个订阅事件';
        els.webhookModalError.classList.remove('hidden');
        return;
      }

      const url = els.webhookUrlInput.value.trim();
      if (!/^https?:\/\//i.test(url)) {
        els.webhookModalError.textContent = 'Webhook URL 必须以 http:// 或 https:// 开头';
        els.webhookModalError.classList.remove('hidden');
        return;
      }

      const targetType = els.webhookTargetType.value === 'personal_bot' ? 'personal_bot' : 'user';
      const body = {
        name: els.webhookNameInput.value.trim(),
        targetType,
        projectId: els.webhookProjectSelect.value || null,
        url,
        events,
        enabled: Boolean(els.webhookEnabledCheckbox.checked)
      };

      if (targetType === 'personal_bot') {
        const handle = els.webhookBotSelect.value.trim();
        if (!handle) {
          els.webhookModalError.textContent = '请选择目标个人 Bot';
          els.webhookModalError.classList.remove('hidden');
          return;
        }
        const matched = (state.webhookPersonalBots || []).find((b) => b.handle === handle);
        body.targetBotHandle = handle;
        if (matched && matched.ownerUserId) {
          body.targetUserId = matched.ownerUserId;
        }
      } else {
        body.targetUserId = els.webhookUserSelect.value;
      }

      const secretVal = els.webhookSecretInput.value.trim();
      if (state.editingWebhook && els.webhookClearSecret.checked) {
        body.clearSecret = true;
      } else if (secretVal) {
        body.secret = secretVal;
      }

      els.webhookModalSubmit.disabled = true;
      try {
        if (state.editingWebhook) {
          await apiRequest('/api/admin/webhooks/' + encodeURIComponent(state.editingWebhook.id), {
            method: 'PUT',
            body
          });
          showGlobalAlert('Webhook 规则已更新', 'success');
        } else {
          await apiRequest('/api/admin/webhooks', {
            method: 'POST',
            body
          });
          showGlobalAlert('Webhook 规则已创建', 'success');
        }
        closeWebhookModal();
        await loadWebhooks();
      } catch (err) {
        els.webhookModalError.textContent = (err && err.message) || '保存失败';
        els.webhookModalError.classList.remove('hidden');
      } finally {
        els.webhookModalSubmit.disabled = false;
      }
    });
  }


  async function loadMcpEvents() {
    const data = await apiRequest('/api/admin/mcp-events');
    const info = data || {};
    if (els.mcpHttpsWarning) {
      els.mcpHttpsWarning.classList.toggle('hidden', Boolean(info.isHttps && info.mcpUrl));
    }
    if (els.mcpRemoteUrl) {
      els.mcpRemoteUrl.value = info.mcpUrl || '';
    }
    if (els.copyMcpUrlBtn) {
      els.copyMcpUrlBtn.disabled = !info.mcpUrl;
    }
    const subs = Array.isArray(info.subscriptions) ? info.subscriptions : [];
    const deliveries = Array.isArray(info.recentDeliveries) ? info.recentDeliveries : [];
    if (els.mcpSubsTotalBadge) els.mcpSubsTotalBadge.textContent = String(subs.length);
    if (els.mcpTokensBadge) {
      els.mcpTokensBadge.textContent = '活跃 OAuth Token: ' + String(info.activeOAuthTokens || 0);
    }

    if (els.mcpSubsTbody) {
      els.mcpSubsTbody.innerHTML = '';
      if (!subs.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 7;
        td.className = 'hint';
        td.textContent = '暂无 MCP Events 订阅记录';
        tr.appendChild(td);
        els.mcpSubsTbody.appendChild(tr);
      } else {
        for (const sub of subs) {
          const tr = document.createElement('tr');
          const cells = [
            (sub.subscriptionId || '') + ' (' + (sub.eventName || '') + ')',
            (sub.userName || '-') + (sub.userEmail ? ' (' + sub.userEmail + ')' : ''),
            (sub.projectName || sub.projectId || '-') + ' / @' + (sub.botHandle || sub.botDisplayName || sub.botId || '-'),
            sub.callbackHost || '-',
            (sub.enabled ? '启用' : '已停用') + (sub.expiresAt ? ' · 有效期至 ' + sub.expiresAt : ''),
            (sub.lastStatus != null ? 'HTTP ' + sub.lastStatus : '-') + (sub.lastError ? ' · ' + sub.lastError : '')
          ];
          for (const text of cells) {
            const td = document.createElement('td');
            td.textContent = text;
            tr.appendChild(td);
          }
          const actionTd = document.createElement('td');
          actionTd.className = 'col-action';
          if (sub.enabled) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-danger btn-sm';
            btn.textContent = '撤销订阅';
            btn.addEventListener('click', async () => {
              if (!window.confirm('确认撤销订阅 ' + sub.subscriptionId + '？撤销后立即停止推送。')) return;
              try {
                await apiRequest('/api/admin/mcp-events/subscriptions/' + encodeURIComponent(sub.subscriptionId) + '/revoke', { method: 'POST' });
                showGlobalAlert('订阅已撤销', 'success');
                await loadMcpEvents();
              } catch (err) {
                showGlobalAlert((err && err.message) || '撤销失败', 'error');
              }
            });
            actionTd.appendChild(btn);
          } else {
            actionTd.textContent = '已撤销';
          }
          tr.appendChild(actionTd);
          els.mcpSubsTbody.appendChild(tr);
        }
      }
    }

    if (els.mcpDeliveriesTbody) {
      els.mcpDeliveriesTbody.innerHTML = '';
      if (!deliveries.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 6;
        td.className = 'hint';
        td.textContent = '暂无投递记录';
        tr.appendChild(td);
        els.mcpDeliveriesTbody.appendChild(tr);
      } else {
        for (const d of deliveries) {
          const tr = document.createElement('tr');
          const cells = [
            d.eventId || '-',
            d.eventName || '-',
            d.status || '-',
            String(d.attemptCount || 0),
            (d.lastHttpStatus != null ? 'HTTP ' + d.lastHttpStatus : '-') + (d.lastError ? ' · ' + d.lastError : ''),
            d.deliveredAt || d.createdAt || '-'
          ];
          for (const text of cells) {
            const td = document.createElement('td');
            td.textContent = text;
            tr.appendChild(td);
          }
          els.mcpDeliveriesTbody.appendChild(tr);
        }
      }
    }
  }

  if (els.reloadMcpEventsBtn) {
    els.reloadMcpEventsBtn.addEventListener('click', () => { void loadMcpEvents(); });
  }
  if (els.copyMcpUrlBtn) {
    els.copyMcpUrlBtn.addEventListener('click', async () => {
      const val = els.mcpRemoteUrl && els.mcpRemoteUrl.value;
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        showGlobalAlert('已复制远程 MCP URL', 'success');
      } catch {
        els.mcpRemoteUrl.select();
        document.execCommand('copy');
        showGlobalAlert('已复制远程 MCP URL', 'success');
      }
    });
  }

  async function loadInvites() {
    const data = await apiRequest('/api/admin/invites');
    renderInvites(data);
  }

  async function loadActiveTab() {
    showGlobalAlert('', 'success');
    try {
      if (state.activeTab === 'status') {
        await loadStatus();
      } else if (state.activeTab === 'settings') {
        await loadSettings();
      } else if (state.activeTab === 'users') {
        await loadUsers();
      } else if (state.activeTab === 'invites') {
        await loadInvites();
      } else if (state.activeTab === 'projects') {
        await loadProjects();
      } else if (state.activeTab === 'webhooks') {
        await loadWebhooks();
      } else if (state.activeTab === 'mcp-events') {
        await loadMcpEvents();
      }
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) return;
      showGlobalAlert(err.message || '加载失败', 'error');
    }
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    els.tabButtons.forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      if (isActive) {
        document.getElementById('page-heading').textContent = btn.textContent.trim();
        document.getElementById('page-summary').textContent = btn.dataset.help;
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    Object.keys(els.tabPanels).forEach((key) => {
      els.tabPanels[key].classList.toggle('hidden', key !== tabName);
    });
    void loadActiveTab();
  }


  // ---- 删除成员 ----
  function openDeleteUserModal(user) {
    if (!els.deleteUserBackdrop) return;
    state.deleteTarget = user;
    state.deleteBusy = false;
    const name = user.name || user.email || '该成员';
    els.deleteUserTarget.textContent =
      '即将删除成员「' + name + '」（' + (user.email || '无邮箱') + '）';
    els.deleteUserError.classList.add('hidden');
    els.deleteUserError.textContent = '';
    els.deleteUserAck.checked = false;
    els.deleteUserSubmit.disabled = true;
    els.deleteUserSubmit.textContent = '确认删除';
    els.deleteUserBackdrop.classList.remove('hidden');
    els.deleteUserAck.focus();
  }

  function closeDeleteUserModal(force) {
    if (state.deleteBusy && !force) return;
    state.deleteTarget = null;
    if (els.deleteUserBackdrop) els.deleteUserBackdrop.classList.add('hidden');
  }

  async function submitDeleteUser(event) {
    event.preventDefault();
    const target = state.deleteTarget;
    if (!target || state.deleteBusy || !els.deleteUserAck.checked) return;
    state.deleteBusy = true;
    els.deleteUserSubmit.disabled = true;
    els.deleteUserSubmit.textContent = '删除中...';
    els.deleteUserError.classList.add('hidden');
    try {
      await apiRequest('/api/admin/users/' + encodeURIComponent(target.id), {
        method: 'DELETE',
        skipAuthRedirect: true
      });
      state.deleteBusy = false;
      closeDeleteUserModal(true);
      showGlobalAlert('已删除成员「' + (target.name || target.email) + '」。', 'success');
      await Promise.all([loadUsers(), loadStatus()]);
    } catch (err) {
      state.deleteBusy = false;
      if (err && err.status === 401) {
        closeDeleteUserModal(true);
        setSession('', '');
        showLoginView(err.message || '登录状态已失效，请重新登录');
        return;
      }
      els.deleteUserError.textContent = (err && err.message) || '删除成员失败';
      els.deleteUserError.classList.remove('hidden');
      els.deleteUserSubmit.disabled = !els.deleteUserAck.checked;
      els.deleteUserSubmit.textContent = '确认删除';
    }
  }

  function openResetModal(user) {
    state.resetTarget = user;
    els.resetTitle.textContent = '重置密码 · ' + (user.name || user.email);
    els.resetDesc.textContent =
      '将重置用户「' + (user.name || user.email) + '」（' + (user.email || '无邮箱') +
      '）的密码。操作会立即让该用户所有旧登录令牌失效并断开在线连接。';
    els.resetNewPassword.value = '';
    els.resetError.classList.add('hidden');
    els.resetError.textContent = '';
    els.resetForm.classList.remove('hidden');
    els.resetResult.classList.add('hidden');
    els.resetTempPassword.textContent = '';
    els.resetCopyBtn.textContent = '复制密码';
    els.resetBackdrop.classList.remove('hidden');
  }

  function closeResetModal() {
    state.resetTarget = null;
    els.resetBackdrop.classList.add('hidden');
    els.resetNewPassword.value = '';
    els.resetTempPassword.textContent = '';
  }

  els.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showLoginError('');
    const email = els.loginEmail.value.trim();
    const password = els.loginPassword.value;
    if (!email || !password) return;
    els.loginSubmit.disabled = true;
    els.loginSubmit.textContent = '登录中...';
    try {
      const data = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: { email, password },
        skipAuthRedirect: true
      });
      if (!data || !data.token) {
        throw new Error('登录响应缺少令牌');
      }
      setSession(data.token, (data.user && data.user.email) || email);
      els.loginPassword.value = '';
      // 验证管理后台权限
      const statusData = await apiRequest('/api/admin/status', { skipAuthRedirect: true });
      showAppView();
      renderStatus(statusData);
      switchTab('status');
    } catch (err) {
      setSession('', '');
      showLoginError(err.message || '登录失败');
    } finally {
      els.loginSubmit.disabled = false;
      els.loginSubmit.textContent = '登录管理后台';
    }
  });

  els.logoutBtn.addEventListener('click', () => {
    setSession('', '');
    showLoginView('');
  });

  els.refreshAllBtn.addEventListener('click', () => {
    void loadActiveTab();
  });

  els.reloadStatusBtn.addEventListener('click', () => {
    void loadActiveTab();
  });

  els.tabButtons.forEach((btn) => {
    btn.addEventListener('keydown', (event) => {
      const keys = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End'];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const tabs = els.tabButtons;
      const offset = keys.indexOf(event.key) < 2 ? -1 : 1;
      const i = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
        : (tabs.indexOf(btn) + tabs.length + offset) % tabs.length;
      tabs[i].focus();
      tabs[i].click();
    });
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab || 'status');
    });
  });

  els.settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showGlobalAlert('', 'success');
    els.saveSettingsBtn.disabled = true;
    els.saveSettingsBtn.textContent = '保存中...';
    try {
      const portRaw = els.smtpPort.value.trim();
      const smtpPayload = {
        host: els.smtpHost.value.trim(),
        port: portRaw ? Number(portRaw) : undefined,
        secure: els.smtpSecure.checked,
        user: els.smtpUser.value.trim(),
        from: els.smtpFrom.value.trim()
      };
      if (els.smtpClearPass.checked) {
        smtpPayload.clearPassword = true;
      } else if (els.smtpPass.value) {
        smtpPayload.pass = els.smtpPass.value;
      }
      const generalPayload = {
        publicBaseUrl: els.generalPublicUrl.value.trim(),
        allowPublicRegistration: els.generalAllowReg.checked,
        resetCodeTtlMinutes: Number(els.generalResetTtl.value)
      };
      const maxTokensRaw = els.aiMaxTokens.value.trim();
      const aiPayload = {
        baseUrl: els.aiBaseUrl.value.trim(),
        model: els.aiModel.value.trim(),
        maxTokens: maxTokensRaw ? Number(maxTokensRaw) : undefined
      };
      if (els.aiClearKey.checked) {
        aiPayload.clearApiKey = true;
      } else if (els.aiApiKey.value) {
        aiPayload.apiKey = els.aiApiKey.value;
      }
      const updated = await apiRequest('/api/admin/settings', {
        method: 'PUT',
        body: { smtp: smtpPayload, general: generalPayload, ai: aiPayload }
      });
      renderSettings(updated);
      showGlobalAlert('系统参数已保存并立即生效。', 'success');
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) return;
      showGlobalAlert(err.message || '保存配置失败', 'error');
    } finally {
      els.saveSettingsBtn.disabled = false;
      els.saveSettingsBtn.textContent = '保存配置（热生效）';
    }
  });

  els.smtpTestForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const to = els.smtpTestTo.value.trim();
    if (!to) return;
    showGlobalAlert('', 'success');
    els.smtpTestBtn.disabled = true;
    els.smtpTestBtn.textContent = '发送中...';
    try {
      const data = await apiRequest('/api/admin/settings/smtp/test', {
        method: 'POST',
        body: { to }
      });
      showGlobalAlert((data && data.message) || '测试邮件已发送，请检查收件箱。', 'success');
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) return;
      showGlobalAlert(err.message || '发送测试邮件失败', 'error');
    } finally {
      els.smtpTestBtn.disabled = false;
      els.smtpTestBtn.textContent = '发送测试邮件';
    }
  });


  els.aiTestForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showGlobalAlert('', 'success');
    els.aiTestResult.textContent = '';
    els.aiTestBtn.disabled = true;
    els.aiTestBtn.textContent = '探测中...';
    try {
      const data = await apiRequest('/api/admin/settings/ai/test', {
        method: 'POST',
        body: {}
      });
      const detail = (data && data.message) ||
        (data && data.model ? ('连通成功（模型：' + data.model + (data.latencyMs ? '，耗时 ' + data.latencyMs + 'ms' : '') + '）') : 'AI 模型代理连通测试通过。');
      els.aiTestResult.textContent = detail;
      showGlobalAlert(detail, 'success');
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) return;
      const msg = err.message || 'AI 模型连通测试失败';
      els.aiTestResult.textContent = msg;
      showGlobalAlert(msg, 'error');
    } finally {
      els.aiTestBtn.disabled = false;
      els.aiTestBtn.textContent = '测试连通';
    }
  });

  els.userSearchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void loadUsers().catch((err) => {
      if (err && (err.status === 401 || err.status === 403)) return;
      showGlobalAlert(err.message || '搜索用户失败', 'error');
    });
  });


  if (els.deleteUserAck) {
    els.deleteUserAck.addEventListener('change', () => {
      els.deleteUserSubmit.disabled = state.deleteBusy || !els.deleteUserAck.checked;
    });
  }
  if (els.deleteUserClose) els.deleteUserClose.addEventListener('click', () => closeDeleteUserModal(false));
  if (els.deleteUserCancel) els.deleteUserCancel.addEventListener('click', () => closeDeleteUserModal(false));
  if (els.deleteUserForm) els.deleteUserForm.addEventListener('submit', (event) => void submitDeleteUser(event));
  if (els.deleteUserBackdrop) {
    els.deleteUserBackdrop.addEventListener('click', (event) => {
      if (event.target === els.deleteUserBackdrop) closeDeleteUserModal(false);
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && els.deleteUserBackdrop && !els.deleteUserBackdrop.classList.contains('hidden')) {
      closeDeleteUserModal(false);
    }
  });

  els.resetClose.addEventListener('click', closeResetModal);
  els.resetCancel.addEventListener('click', closeResetModal);
  els.resetDoneBtn.addEventListener('click', closeResetModal);

  els.resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.resetTarget) return;
    els.resetError.classList.add('hidden');
    els.resetError.textContent = '';
    const newPassword = els.resetNewPassword.value;
    if (newPassword && (newPassword.length < 8 || newPassword.length > 128)) {
      els.resetError.textContent = '新密码长度需在 8–128 位之间';
      els.resetError.classList.remove('hidden');
      return;
    }
    els.resetSubmit.disabled = true;
    els.resetSubmit.textContent = '重置中...';
    try {
      const data = await apiRequest(
        '/api/admin/users/' + encodeURIComponent(state.resetTarget.id) + '/reset-password',
        {
          method: 'POST',
          body: newPassword ? { newPassword } : {}
        }
      );
      if (data && data.temporaryPassword) {
        els.resetTempPassword.textContent = data.temporaryPassword;
        els.resetForm.classList.add('hidden');
        els.resetResult.classList.remove('hidden');
        showGlobalAlert('已为「' + (state.resetTarget.name || state.resetTarget.email) + '」生成一次性临时密码。', 'success');
      } else {
        const label = state.resetTarget.name || state.resetTarget.email;
        closeResetModal();
        showGlobalAlert('已重置「' + label + '」的密码，原有登录态已失效。', 'success');
      }
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        closeResetModal();
        return;
      }
      els.resetError.textContent = err.message || '重置密码失败';
      els.resetError.classList.remove('hidden');
    } finally {
      els.resetSubmit.disabled = false;
      els.resetSubmit.textContent = '确认重置';
    }
  });

  els.resetCopyBtn.addEventListener('click', async () => {
    const pwd = els.resetTempPassword.textContent || '';
    if (!pwd) return;
    try {
      await navigator.clipboard.writeText(pwd);
      els.resetCopyBtn.textContent = '已复制';
    } catch {
      els.resetError.textContent = '复制失败，请手动选中密码复制';
      els.resetError.classList.remove('hidden');
    }
  });

  async function bootstrap() {
    if (!state.token) {
      showLoginView('');
      return;
    }
    try {
      const statusData = await apiRequest('/api/admin/status');
      showAppView();
      renderStatus(statusData);
    } catch {
      // apiRequest 已处理 401/403 跳转
    }
  }

  void bootstrap();

  if (els.reloadInvitesBtn) {
    els.reloadInvitesBtn.addEventListener('click', () => {
      void loadInvites().catch((err) => showGlobalAlert((err && err.message) || '刷新失败', 'error'));
    });
  }

  if (els.inviteCreateForm) {
    els.inviteCreateForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const teamId = els.inviteTeamSelect.value;
      if (!teamId) {
        showGlobalAlert('请先选择团队', 'error');
        return;
      }
      els.inviteCreateBtn.disabled = true;
      els.inviteCreateBtn.textContent = '生成中...';
      try {
        const body = { teamId };
        if (els.inviteExpiresDays.value.trim() !== '') {
          body.expiresInDays = Number(els.inviteExpiresDays.value.trim());
        }
        if (els.inviteMaxUses.value.trim() !== '') {
          body.maxUses = Number(els.inviteMaxUses.value.trim());
        }
        const created = await apiRequest('/api/admin/invites', {
          method: 'POST',
          body
        });
        showGlobalAlert('邀请码已生成：' + (created.code || ''), 'success');
        await loadInvites();
      } catch (err) {
        showGlobalAlert((err && err.message) || '生成邀请码失败', 'error');
      } finally {
        els.inviteCreateBtn.disabled = false;
        els.inviteCreateBtn.textContent = '生成邀请码';
      }
    });
  }


  async function openCreateUserModal() {
    els.createUserError.classList.add('hidden');
    els.createUserError.textContent = '';
    els.createUserForm.classList.remove('hidden');
    els.createUserResult.classList.add('hidden');
    els.createUserEmail.value = '';
    els.createUserName.value = '';
    els.createUserPassword.value = '';
    els.createUserRole.value = '开发';
    els.createUserIsAdmin.checked = false;
    els.createUserTempPassword.textContent = '';
    els.createUserCopyBtn.textContent = '复制密码';

    clearNode(els.createUserTeam);
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '暂不加入团队';
    els.createUserTeam.appendChild(noneOpt);
    try {
      const data = await apiRequest('/api/admin/invites');
      const teams = Array.isArray(data.teams) ? data.teams : [];
      teams.forEach((t, idx) => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.name;
        els.createUserTeam.appendChild(opt);
        if (idx === 0) els.createUserTeam.value = t.id;
      });
    } catch {
      // 忽略团队拉取失败，仍可创建无团队账号
    }
    els.createUserBackdrop.classList.remove('hidden');
  }

  function closeCreateUserModal() {
    els.createUserBackdrop.classList.add('hidden');
    els.createUserPassword.value = '';
    els.createUserTempPassword.textContent = '';
  }

  if (els.openCreateUserBtn) {
    els.openCreateUserBtn.addEventListener('click', () => {
      void openCreateUserModal();
    });
  }
  if (els.createUserClose) els.createUserClose.addEventListener('click', closeCreateUserModal);
  if (els.createUserCancel) els.createUserCancel.addEventListener('click', closeCreateUserModal);
  if (els.createUserDoneBtn) els.createUserDoneBtn.addEventListener('click', closeCreateUserModal);
  if (els.createUserCopyBtn) {
    els.createUserCopyBtn.addEventListener('click', async () => {
      const pwd = els.createUserTempPassword.textContent || '';
      if (!pwd) return;
      try {
        await navigator.clipboard.writeText(pwd);
        els.createUserCopyBtn.textContent = '已复制';
      } catch {
        els.createUserCopyBtn.textContent = '请手动复制';
      }
    });
  }
  if (els.createUserForm) {
    els.createUserForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      els.createUserError.classList.add('hidden');
      els.createUserError.textContent = '';
      els.createUserSubmit.disabled = true;
      els.createUserSubmit.textContent = '创建中...';
      try {
        const body = {
          email: els.createUserEmail.value.trim(),
          name: els.createUserName.value.trim(),
          role: els.createUserRole.value.trim() || '其他',
          isAdmin: Boolean(els.createUserIsAdmin.checked)
        };
        if (els.createUserPassword.value) body.password = els.createUserPassword.value;
        if (els.createUserTeam.value) body.teamId = els.createUserTeam.value;

        const resData = await apiRequest('/api/admin/users', {
          method: 'POST',
          body
        });
        await loadUsers();
        if (resData && resData.temporaryPassword) {
          els.createUserTempPassword.textContent = resData.temporaryPassword;
          els.createUserForm.classList.add('hidden');
          els.createUserResult.classList.remove('hidden');
        } else {
          closeCreateUserModal();
          showGlobalAlert('已创建用户：' + body.email, 'success');
        }
      } catch (err) {
        els.createUserError.textContent = (err && err.message) || '创建用户失败';
        els.createUserError.classList.remove('hidden');
      } finally {
        els.createUserSubmit.disabled = false;
        els.createUserSubmit.textContent = '确认创建';
      }
    });
  }

})();
