window.__ModuleLoader__.load({
  id: 'dsh-workspace-keeper',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const name = 'dsh-workspace-keeper';
    const inject = ['slots'];
    const SIDEBAR_PANEL_ID = 'workspace-keeper';
    const API_BASE = 'api/dsh-workspace-keeper';
    const POLL_MS = 3000;
    const REASON_MIN = 4;
    const REASON_MAX = 500;

    const STATUS_LABEL = {
      queued: '排队中',
      running: '撰写中',
      verifying: '核查中',
      archived: '已归档',
      failed: '失败',
      skipped: '已跳过',
      none: '未归档',
    };

    const styles = {
      panel: {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        fontFamily: 'inherit', fontSize: 13, color: 'inherit', background: 'transparent',
      },
      header: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px',
        borderBottom: '1px solid rgba(128,128,128,0.25)', flex: '0 0 auto',
      },
      title: { fontWeight: 600, fontSize: 14, flex: '1 1 auto', minWidth: 0 },
      smallBtn: {
        border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, background: 'transparent',
        color: 'inherit', fontSize: 12, padding: '3px 8px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      primaryBtn: {
        border: '1px solid transparent', borderRadius: 6, background: '#4d6bfe', color: '#fff',
        fontSize: 12, padding: '4px 10px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      dangerBtn: {
        border: '1px solid rgba(210,90,74,0.5)', borderRadius: 6, background: 'transparent',
        color: 'inherit', fontSize: 12, padding: '3px 8px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      body: { flex: '1 1 auto', overflowY: 'auto', padding: '10px 12px', minHeight: 0 },
      summaryRow: { display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 },
      chip: {
        border: '1px solid rgba(128,128,128,0.3)', borderRadius: 999, padding: '2px 8px',
        fontSize: 11, opacity: 0.9, whiteSpace: 'nowrap',
      },
      card: {
        border: '1px solid rgba(128,128,128,0.28)', borderRadius: 8, padding: '8px 10px',
        marginBottom: 8, background: 'rgba(127,127,127,0.05)',
      },
      cardHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 },
      cardTitle: { fontWeight: 600, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      muted: { opacity: 0.68, fontSize: 12, lineHeight: 1.45, wordBreak: 'break-word' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11 },
      row: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 0', borderTop: '1px dashed rgba(128,128,128,0.2)' },
      rowMain: { flex: '1 1 auto', minWidth: 0 },
      badge: (tone) => ({
        display: 'inline-block', borderRadius: 4, padding: '0 5px', fontSize: 10, lineHeight: '16px',
        border: '1px solid rgba(128,128,128,0.35)',
        background: tone === 'warn' ? 'rgba(226,160,63,0.18)' : tone === 'ok' ? 'rgba(63,185,80,0.16)' : tone === 'bad' ? 'rgba(210,90,74,0.18)' : 'rgba(128,128,128,0.12)',
      }),
      error: {
        border: '1px solid rgba(210,90,74,0.5)', borderRadius: 6, padding: '6px 8px', marginBottom: 8,
        fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'rgba(210,90,74,0.08)',
      },
      sectionTitle: { fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.6, margin: '12px 0 6px' },
      overlay: {
        position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      },
      modal: {
        width: 'min(420px, 100%)', maxHeight: '80vh', overflowY: 'auto', borderRadius: 10,
        border: '1px solid rgba(128,128,128,0.35)', background: 'var(--bg-primary, #1e1e1e)',
        color: 'var(--text-primary, #e6e6e6)', padding: 14, boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
      },
      textarea: {
        width: '100%', boxSizing: 'border-box', minHeight: 84, resize: 'vertical', borderRadius: 6,
        border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
        fontFamily: 'inherit', fontSize: 13, padding: 8, marginTop: 6,
      },
      select: {
        width: '100%', boxSizing: 'border-box', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)',
        background: 'transparent', color: 'inherit', fontSize: 13, padding: 6, marginTop: 4,
      },
      modalActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 },
    };

    async function apiFetch(path, options) {
      const url = API_BASE + path;
      const res = await fetch(url, {
        ...options,
        headers: { accept: 'application/json', ...(options && options.headers ? options.headers : {}) },
        credentials: 'same-origin',
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok) {
        const message = data && data.error ? data.error : 'HTTP ' + res.status;
        const err = new Error(message);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    function fmtTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function lifecycleText(life) {
      if (!life) return '';
      if (life.archived) return '已归档';
      if (life.expired) return '已过期 ' + life.overdueDays + ' 天';
      return '活跃 · ' + life.ageDays + ' 天前';
    }

    function toneForStatus(status) {
      if (status === 'archived') return 'ok';
      if (status === 'failed') return 'bad';
      if (status === 'queued' || status === 'running' || status === 'verifying') return 'warn';
      return 'neutral';
    }

    function Icon(props) {
      const size = (props && props.size) || 16;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 1.8, y: 2.2, width: 3.6, height: 11.6, rx: 1 }),
      h('rect', { x: 6.4, y: 2.2, width: 7.8, height: 5, rx: 1 }),
      h('rect', { x: 6.4, y: 8.8, width: 7.8, height: 5, rx: 1 }));
    }

    function ArchiveModal(props) {
      const target = props.target;
      const [reason, setReason] = useState('');
      const [outcome, setOutcome] = useState('completed');
      const [submitting, setSubmitting] = useState(false);
      const [error, setError] = useState('');
      const trimmed = reason.trim();
      const tooShort = trimmed.length < REASON_MIN;
      const tooLong = trimmed.length > REASON_MAX;
      const valid = !tooShort && !tooLong;

      const close = () => { if (!submitting) props.onClose(); };
      const submit = async () => {
        if (!valid || submitting) return;
        setSubmitting(true);
        setError('');
        try {
          const payload = {
            scope: target.scope, projectKey: target.projectKey, reason: trimmed,
          };
          if (target.scope === 'session') payload.sessionId = target.sessionId;
          else payload.outcome = outcome;
          const data = await apiFetch('/archive', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          props.onDone(data);
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          setSubmitting(false);
        }
      };

      return h('div', { style: styles.overlay, role: 'dialog', 'aria-modal': 'true', onClick: close },
        h('div', { style: styles.modal, onClick: (e) => e.stopPropagation() },
          h('div', { style: { fontWeight: 600, fontSize: 14, marginBottom: 4 } }, target.scope === 'session' ? '归档会话' : '项目收尾归档'),
          h('div', { style: styles.muted }, target.title),
          h('div', { style: { ...styles.muted, marginTop: 4 } },
            '将生成 ', h('span', { style: styles.mono }, target.archiveTarget || '（待定）'),
            '，由独立作者撰写、独立 verifier 核查；通过后落盘，不通过不改任何文件。'),
          target.scope === 'project' ? h('div', { style: { marginTop: 10 } },
            h('div', { style: { fontSize: 12 } }, '结果（outcome）'),
            h('select', { style: styles.select, value: outcome, disabled: submitting, onChange: (e) => setOutcome(e.target.value) },
              h('option', { value: 'completed' }, 'completed · 已完成'),
              h('option', { value: 'abandoned' }, 'abandoned · 已放弃'),
              h('option', { value: 'superseded' }, 'superseded · 被取代'))) : null,
          h('div', { style: { marginTop: 10 } },
            h('div', { style: { fontSize: 12 } }, '归档理由（必填，' + REASON_MIN + '–' + REASON_MAX + ' 字）'),
            h('textarea', {
              style: styles.textarea, value: reason, disabled: submitting, autoFocus: true,
              placeholder: '例如：用户说这一阶段已经完成，可以归档了',
              onChange: (e) => setReason(e.target.value),
            }),
            h('div', { style: { ...styles.muted, textAlign: 'right', marginTop: 2 } }, trimmed.length + ' / ' + REASON_MAX)),
          error ? h('div', { style: { ...styles.error, marginTop: 8, marginBottom: 0 } }, error) : null,
          h('div', { style: styles.modalActions },
            h('button', { type: 'button', style: styles.smallBtn, disabled: submitting, onClick: close }, '取消'),
            h('button', {
              type: 'button', style: { ...styles.primaryBtn, opacity: (!valid || submitting) ? 0.5 : 1 },
              disabled: !valid || submitting, onClick: submit,
            }, submitting ? '提交中…' : '确认归档'))));
    }

    function RequestLine(props) {
      const r = props.request;
      const tone = toneForStatus(r.status);
      return h('div', { style: { ...styles.row, borderTop: props.first ? 'none' : undefined } },
        h('div', { style: styles.rowMain },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: styles.badge(tone) }, STATUS_LABEL[r.status] || r.status),
            h('span', { style: styles.muted }, (r.scope === 'session' ? '会话' : '项目') + ' · ' + r.projectKey),
            h('span', { style: styles.muted }, fmtTime(r.updatedAt || r.createdAt))),
          h('div', { style: { ...styles.muted, marginTop: 2 } }, r.reason),
          r.error ? h('div', { style: { ...styles.muted, marginTop: 2, color: '#d25a4a' } }, r.error) : null,
          r.archivePath ? h('div', { style: { ...styles.mono, marginTop: 2 } }, r.archivePath) : null));
    }

    function BoardPanel() {
      const [board, setBoard] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [modalTarget, setModalTarget] = useState(null);
      const [notice, setNotice] = useState('');
      const alive = useRef(true);
      const busy = useRef(false);

      const refresh = useCallback(async () => {
        if (busy.current) return;
        busy.current = true;
        try {
          const data = await apiFetch('/board', { method: 'GET' });
          if (!alive.current) return;
          setBoard(data);
          setError('');
        } catch (err) {
          if (!alive.current) return;
          setError(String(err && err.message ? err.message : err));
        } finally {
          busy.current = false;
          if (alive.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        alive.current = true;
        refresh();
        const timer = setInterval(() => { refresh(); }, POLL_MS);
        return () => { alive.current = false; clearInterval(timer); };
      }, [refresh]);

      const openArchive = (target) => { setNotice(''); setModalTarget(target); };
      const onDone = (data) => {
        setModalTarget(null);
        if (data && data.duplicate) setNotice('已有进行中的归档请求，未重复启动。');
        else if (data && data.started) setNotice('已启动归档流水线，正在撰写与核查…');
        else setNotice('归档请求已排队；有可用会话且空闲时会自动处理。');
        refresh();
      };

      const summary = board && board.summary ? board.summary : null;
      const projects = board && Array.isArray(board.projects) ? board.projects : [];
      const unrouted = board && Array.isArray(board.unrouted) ? board.unrouted : [];
      const recent = board && Array.isArray(board.recentRequests) ? board.recentRequests : [];

      return h('div', { style: styles.panel },
        h('div', { style: styles.header },
          h('div', { style: styles.title }, '工作区看板'),
          summary && summary.running ? h('span', { style: styles.badge('warn') }, '归档运行中') : null,
          h('button', { type: 'button', style: styles.smallBtn, onClick: refresh }, '刷新')),
        h('div', { style: styles.body },
          notice ? h('div', { style: { ...styles.chip, marginBottom: 8, display: 'block', borderRadius: 6, padding: '5px 8px' } }, notice) : null,
          error ? h('div', { style: styles.error }, error) : null,
          loading && !board ? h('div', { style: styles.muted }, '加载中…') : null,
          summary ? h('div', { style: styles.summaryRow },
            h('span', { style: styles.chip }, '项目 ' + summary.activeProjects + ' 活跃 / ' + summary.archivedProjects + ' 已归档'),
            h('span', { style: styles.chip }, '会话 ' + summary.openSessions + ' 未归档 / ' + summary.archivedSessions + ' 已归档'),
            summary.unrouted ? h('span', { style: styles.chip }, '未归属 ' + summary.unrouted) : null,
            summary.pendingArchiveRequests ? h('span', { style: styles.chip }, '进行中请求 ' + summary.pendingArchiveRequests) : null) : null,
          !loading && board && projects.length === 0 ? h('div', { style: styles.muted }, '还没有项目。先在会话里用 workspace_session_route 归属项目。') : null,
          projects.map((p) => {
            const archived = p.archiveState === 'archived' || Boolean(p.archivedAt);
            const activeReq = p.archiveRequest;
            const statusTone = archived || p.status === 'done' ? 'ok' : p.status === 'paused' ? 'warn' : 'neutral';
            return h('div', { key: p.key, style: styles.card },
              h('div', { style: styles.cardHead },
                h('div', { style: styles.cardTitle, title: p.title }, p.title),
                h('span', { style: styles.badge(statusTone) }, p.status),
                archived ? h('span', { style: styles.badge('ok') }, '已归档')
                  : activeReq ? h('span', { style: styles.badge(toneForStatus(activeReq.status)) }, STATUS_LABEL[activeReq.status] || activeReq.status)
                    : h('button', {
                      type: 'button', style: styles.dangerBtn,
                      onClick: () => openArchive({ scope: 'project', projectKey: p.key, title: p.title, archiveTarget: p.archiveTarget }),
                    }, '收尾归档')),
              h('div', { style: { ...styles.muted, ...styles.mono } }, p.key),
              p.goal && p.goal !== '（待补充）' ? h('div', { style: { ...styles.muted, marginTop: 3 } }, '目标：' + p.goal) : null,
              p.next ? h('div', { style: { ...styles.muted, marginTop: 2 } }, '下一步：' + p.next) : null,
              archived && p.archivePath ? h('div', { style: { ...styles.muted, ...styles.mono, marginTop: 3 } }, p.archivePath) : null,
              p.archiveError ? h('div', { style: { ...styles.muted, marginTop: 2, color: '#d25a4a' } }, '归档错误：' + p.archiveError) : null,
              activeReq ? h('div', { style: { marginTop: 6 } }, h('div', { style: styles.sectionTitle }, '项目归档'), h(RequestLine, { request: activeReq, first: true })) : null,
              p.sessions && p.sessions.length ? h('div', { style: { marginTop: 6 } }, p.sessions.map((s) => {
                const archivedS = s.lifecycle && s.lifecycle.archived;
                const req = s.archiveRequest;
                const tag = (s.sessionId || '').replace(/^session[-_]/i, '').slice(0, 8);
                const label = '会话 ' + (tag || s.sessionId);
                const lifeTone = archivedS ? 'ok' : s.lifecycle && s.lifecycle.expired ? 'warn' : 'neutral';
                return h('div', { key: s.sessionId, style: styles.row },
                  h('div', { style: styles.rowMain },
                    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                      h('span', { style: styles.mono, title: s.sessionId }, label),
                      h('span', { style: styles.badge(lifeTone) }, lifecycleText(s.lifecycle)),
                      h('span', { style: styles.muted }, (s.turnCount || 0) + ' 轮 · ' + fmtTime(s.lastActivityAt)),
                      archivedS && s.archive && s.archive.archivePath
                        ? h('span', { style: { ...styles.muted, ...styles.mono } }, s.archive.archivePath) : null),
                    req ? h('div', { style: { marginTop: 3 } }, h(RequestLine, { request: req, first: true })) : null,
                    s.archive && s.archive.error && !archivedS
                      ? h('div', { style: { ...styles.muted, marginTop: 2, color: '#d25a4a' } }, '归档错误：' + s.archive.error) : null),
                  !archivedS && !req ? h('button', {
                    type: 'button', style: styles.smallBtn,
                    onClick: () => openArchive({ scope: 'session', projectKey: p.key, sessionId: s.sessionId, title: p.title + ' · ' + label, archiveTarget: s.archiveTarget }),
                  }, '归档会话') : null);
              })) : null);
          }),
          unrouted.length ? h('div', null,
            h('div', { style: styles.sectionTitle }, '未归属会话（不参与项目归档）'),
            unrouted.map((s) => h('div', { key: s.sessionId, style: { ...styles.row, borderTop: 'none', padding: '2px 0' } },
              h('span', { style: { ...styles.mono, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' } }, s.sessionId),
              h('span', { style: styles.muted }, fmtTime(s.lastActivityAt))))) : null,
          recent.length ? h('div', null,
            h('div', { style: styles.sectionTitle }, '最近归档请求'),
            h('div', { style: styles.card }, recent.slice(0, 12).map((r, i) => h(RequestLine, { key: r.requestId, request: r, first: i === 0 })))) : null,
          summary && summary.auto && !summary.auto.enabled ? h('div', { style: { ...styles.muted, marginTop: 8 } }, '插件已停用（enabled=false）。') : null),
        modalTarget ? h(ArchiveModal, { target: modalTarget, onClose: () => setModalTarget(null), onDone }) : null);
    }

    function apply(ctx) {
      const slots = ctx && ctx.slots ? ctx.slots : (typeof ctx.get === 'function' ? ctx.get('slots') : null);
      if (!slots || typeof slots.register !== 'function') return;
      const disposers = [];
      const seat = (name, spec, component, label) => {
        try {
          const register = () => slots.register(spec, component);
          const dispose = typeof slots.inject === 'function' ? slots.inject(name, register) : register();
          if (typeof dispose === 'function') disposers.push(dispose);
        } catch (error) { console.warn('[workspace-keeper] register ' + label + ' failed', error); }
      };
      const off = () => { for (const dispose of disposers.splice(0)) { try { dispose(); } catch (error) { /* ignore */ } } };
      ctx.effect(() => {
        seat('main', { name: 'main', key: SIDEBAR_PANEL_ID }, BoardPanel, 'main panel');
        seat('sidebar.panellist', { name: 'sidebar.panellist', id: SIDEBAR_PANEL_ID, order: 5, label: () => '项目' }, Icon, 'sidebar row');
        return off;
      }, 'workspace-keeper: sidebar board');
    }

    const module = { exports: {} };
    module.exports.apply = apply;
    module.exports.inject = inject;
    module.exports.name = name;
    module.exports.BoardPanel = BoardPanel;
    return module.exports;
  },
});
