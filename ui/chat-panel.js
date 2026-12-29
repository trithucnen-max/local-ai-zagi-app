/*
 * Chat Side-Panel (#/panel): 1-click assistant control, implicit task promotion to ERP, missed-chat summary (/tomtat),
 * Zalo-synced reminder scheduling (/nhac), and instant knowledge teaching (/nho) right next to the open conversation.
 */
(function () {
  'use strict';
  const { T, h, call, toast } = window.AI;
  const K = window.KIT;

  const TRIGGER_OPTS = [
    ['mention', 'Chỉ khi gọi (@tag hoặc /lệnh)'],
    ['command', 'Chỉ khi gõ lệnh /'],
    ['all', 'Tự động trả lời mọi tin'],
  ];

  function put(node, ...children) {
    node.replaceChildren(...children.flat().filter(Boolean));
  }

  function card(title, ...body) {
    return h('div', { class: 'k-card', style: { padding: '12px', marginBottom: '10px' } },
      title ? h('div', { style: { fontWeight: '600', fontSize: '0.88rem', marginBottom: '8px' } }, title) : null,
      ...body.flat().filter(Boolean));
  }

  function mount(root) {
    root.style.padding = '10px';
    root.style.maxWidth = '100%';
    let ctx = null;
    let summaryText = '';

    const wrap = h('div', {});
    put(root, wrap);

    async function refresh() {
      if (!ctx || !ctx.accountId || !ctx.threadId) {
        put(wrap, h('p', { class: 'cx-note' }, T('Mở một cuộc trò chuyện để dùng nhanh Zagi Connect AI.')));
        return;
      }
      let data;
      try {
        data = await call('chatPanelState', { accountId: ctx.accountId, threadId: ctx.threadId, topicId: ctx.topicId || '' });
      } catch (err) {
        put(wrap, K.banner('error', err.message));
        return;
      }

      const { binding, assistants, suggestedTasks, reminders } = data;
      const threadTitle = ctx.threadName || (binding && binding.name) || ctx.threadId;

      if (!assistants.length) {
        put(wrap, card(threadTitle, h('p', { class: 'cx-note' }, T('Chưa có trợ lý nào. Hãy mở trang Zagi Connect AI để tạo trợ lý đầu tiên.'))));
        return;
      }

      // 1. Unbound conversation → 1-click quick bind
      if (!binding) {
        let pickedAssistant = assistants[0].id;
        let pickedTrigger = 'mention';
        const aSelect = K.select({
          options: assistants.map(a => ({ value: a.id, label: a.name })),
          value: pickedAssistant,
          onChange: v => { pickedAssistant = v; },
        });
        const tSelect = K.select({
          options: TRIGGER_OPTS.map(([value, label]) => ({ value, label: T(label) })),
          value: pickedTrigger,
          onChange: v => { pickedTrigger = v; },
        });
        put(wrap, card(threadTitle,
          h('p', { class: 'cx-note', style: { marginBottom: '8px' } }, T('Hội thoại này chưa gắn trợ lý AI.')),
          K.field(T('Chọn trợ lý'), aSelect),
          K.field(T('Chế độ hoạt động'), tSelect),
          h('div', { style: { marginTop: '8px' } },
            K.button({
              label: T('Gắn trợ lý ngay'), kind: 'primary',
              onClick: async () => {
                await call('quickBindThread', {
                  accountId: ctx.accountId,
                  threadId: ctx.threadId,
                  channel: ctx.channel || 'zalo',
                  name: threadTitle,
                  conversationType: ctx.threadType === 'group' ? 'group' : 'user',
                  assistantId: pickedAssistant,
                  trigger: pickedTrigger,
                });
                toast(T('Đã gắn trợ lý cho hội thoại'), 'success');
                await refresh();
              },
            }))));
        return;
      }

      const assistant = assistants.find(a => a.id === binding.assistantId) || assistants[0];

      // 2. Bound header & quick mode controls
      const statusCard = card(`🤖 ${assistant.name} · ${threadTitle}`,
        K.field(T('Chế độ hoạt động'), K.select({
          options: TRIGGER_OPTS.map(([value, label]) => ({ value, label: T(label) })),
          value: binding.trigger,
          onChange: async v => {
            await call('saveGroup', { group: { ...binding, trigger: v } });
            toast(T('Đã đổi chế độ'), 'success');
            await refresh();
          },
        })),
        h('div', { style: { marginTop: '6px' } },
          K.checkbox({
            label: T('Tạm dừng hội thoại này'),
            checked: !!binding.paused,
            onChange: async v => {
              await call('saveGroup', { group: { ...binding, paused: v } });
              await refresh();
            },
          })));

      // 3. Implicit tasks detected automatically
      const tasksCard = suggestedTasks.length
        ? card(T('Đầu việc phát hiện tự động ({{n}})', { n: suggestedTasks.length }),
          suggestedTasks.map(st => h('div', { class: 'cx-sub', style: { padding: '8px', marginBottom: '6px' } },
            h('div', { style: { fontSize: '0.84rem', marginBottom: '6px' } }, st.senderName ? `${st.senderName}: ${st.title}` : st.title),
            h('div', { class: 'cx-row', style: { gap: '6px' } },
              K.button({
                label: T('Lưu việc ERP'), kind: 'primary', size: 'sm',
                onClick: async () => {
                  await call('acceptSuggestedTask', { id: st.id, title: st.title });
                  toast(T('Đã lưu vào Công việc ERP'), 'success');
                  await refresh();
                },
              }),
              K.button({
                label: T('Bỏ'), size: 'sm',
                onClick: async () => {
                  await call('dismissSuggestedTask', { id: st.id });
                  await refresh();
                },
              })))))
        : null;

      // 4. Missed chat summary (/tomtat)
      const summaryBox = h('div', { style: { marginTop: '8px', whiteSpace: 'pre-wrap', fontSize: '0.83rem' } }, summaryText || '');
      const runSummary = async (args, postToChat) => {
        summaryBox.textContent = T('Đang tóm tắt…');
        try {
          const r = await call('panelSummarize', { groupId: binding.id, args, postToChat });
          summaryText = r.text || '';
          summaryBox.textContent = summaryText;
          if (postToChat) toast(T('Đã gửi bản tóm tắt vào hội thoại'), 'success');
        } catch (err) {
          summaryBox.textContent = err.message;
        }
      };
      const summaryCard = card(T('Tóm tắt tin nhắn trôi (/tomtat)'),
        h('div', { class: 'cx-row', style: { gap: '6px', flexWrap: 'wrap' } },
          K.button({ label: T('40 tin gần nhất'), size: 'sm', onClick: () => runSummary('40', false) }),
          K.button({ label: T('2 giờ qua'), size: 'sm', onClick: () => runSummary('2h', false) }),
          K.button({ label: T('Gửi vào chat'), kind: 'primary', size: 'sm', onClick: () => runSummary('40', true) })),
        summaryBox);

      // 5. Reminder synced with Zalo & Zagi Calendar (/nhac)
      const remInput = K.input({ placeholder: T('VD: 15:00 gửi bảng giá gối cổ'), onInput: () => {} });
      const reminderCard = card(T('Đặt nhắc hẹn đồng bộ Zalo (/nhac)'),
        remInput,
        h('div', { style: { marginTop: '6px' } },
          K.button({
            label: T('Đặt nhắc hẹn'), kind: 'primary', size: 'sm',
            onClick: async () => {
              const val = (remInput.ctl || remInput).value.trim();
              if (!val) return;
              const { reminder } = await call('panelRemind', { groupId: binding.id, input: val });
              (remInput.ctl || remInput).value = '';
              toast(reminder.zaloSynced ? T('Đã tạo Nhắc hẹn Zalo & lưu Lịch') : T('Đã đặt lịch nhắc hẹn'), 'success');
              await refresh();
            },
          })),
        reminders.length ? h('div', { style: { marginTop: '8px', fontSize: '0.8rem' } },
          reminders.slice(0, 5).map(r => h('div', { class: 'cx-row', style: { marginTop: '6px', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
            h('span', { class: 'cx-note' }, `⏰ ${r.dueText} — ${r.title}${r.zaloSynced ? ' (Zalo)' : ''}`),
            K.button({
              label: T('Xong'), size: 'sm',
              onClick: async () => {
                await call('completeReminder', { id: r.id });
                toast(T('Đã hoàn thành trên ERP & tắt nhắc hẹn Zalo'), 'success');
                await refresh();
              },
            })))) : null);

      // 6. Quick teach knowledge (/nho)
      const teachInput = K.textarea({ rows: 2, placeholder: T('VD: Gối cổ N85 giá mới 2027 là 1.350.000đ') });
      const teachCard = card(T('Dạy nhanh kiến thức (/nho)'),
        teachInput,
        h('div', { style: { marginTop: '6px' } },
          K.button({
            label: T('Ghi nhớ ngay'), size: 'sm',
            onClick: async () => {
              const val = (teachInput.ctl || teachInput).value.trim();
              if (!val) return;
              const res = await call('panelTeach', { assistantId: assistant.id, text: val });
              (teachInput.ctl || teachInput).value = '';
              toast(res.duplicate ? T('Kiến thức này đã có sẵn') : T('Đã lưu vào kiến thức trợ lý'), 'success');
            },
          })));

      put(wrap, statusCard, tasksCard, summaryCard, reminderCard, teachCard);
    }

    const syncCtx = next => {
      ctx = next || null;
      summaryText = '';
      refresh().catch(() => {});
    };

    if (window.zagi && window.zagi.ready) {
      window.zagi.ready().then(async () => {
        if (window.zagi.ui && typeof window.zagi.ui.context === 'function') {
          syncCtx(await window.zagi.ui.context());
        } else {
          refresh();
        }
        if (window.zagi.ui && typeof window.zagi.ui.onContext === 'function') {
          window.zagi.ui.onContext(syncCtx);
        }
      });
    } else {
      refresh();
    }
  }

  window.AI_PANEL = { mount };
})();
