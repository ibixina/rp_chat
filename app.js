document.addEventListener('DOMContentLoaded', () => {
  // Structured Console Logger
  function logEvent(tag, message, data = null) {
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (data !== null && data !== undefined) {
      console.log(`%c[${timestamp}] %c[${tag}] %c${message}`, 'color: #8696a0;', 'color: #00a884; font-weight: bold;', 'color: #e9edef;', data);
    } else {
      console.log(`%c[${timestamp}] %c[${tag}] %c${message}`, 'color: #8696a0;', 'color: #00a884; font-weight: bold;', 'color: #e9edef;');
    }
  }

  function safeLocalStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      try {
        localStorage.removeItem('persona_db');
        localStorage.setItem(key, value);
      } catch (err) {
        console.warn(`[STORAGE] LocalStorage setItem failed for key '${key}':`, err);
      }
    }
  }

  const MEMORY_AUTO_SYNC_INTERVAL = 12;
  const DEFAULT_OPENROUTER_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';
  const ERNIE_FREE_MODEL = 'baidu/ernie-5.5-flash-preview:free';
  const DEFAULT_LMSTUDIO_MODEL = 'local-model';
  const chatTimeFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

  // -------------------------------------------------------------
  // -------------------------------------------------------------
  // Storage Adapter (Client-Side Storage with IndexedDB & LocalStorage Fallback)
  // -------------------------------------------------------------
  const LocalDB = {
    KEY: 'persona_db',
    DB_NAME: 'PersonaChatDB',
    STORE_NAME: 'kv_store',
    _cache: null,
    _dbPromise: null,
    _savePending: false,
    _saveScheduled: false,
    _savePromise: null,
    _migrationPromise: null,

    getDB() {
      if (!this._dbPromise) {
        this._dbPromise = new Promise((resolve) => {
          if (typeof window === 'undefined' || !window.indexedDB) {
            return resolve(null);
          }
          const request = indexedDB.open(this.DB_NAME, 1);
          request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(this.STORE_NAME)) {
              db.createObjectStore(this.STORE_NAME);
            }
          };
          request.onsuccess = (e) => resolve(e.target.result);
          request.onerror = (e) => {
            console.warn('[STORAGE] IndexedDB open error:', e);
            resolve(null);
          };
        });
      }
      return this._dbPromise;
    },

    async getIDB(key) {
      try {
        const db = await this.getDB();
        if (!db) return null;
        return new Promise((resolve) => {
          const tx = db.transaction(this.STORE_NAME, 'readonly');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        });
      } catch (err) {
        console.warn('[STORAGE] IndexedDB read error:', err);
        return null;
      }
    },

    async setIDB(key, val) {
      try {
        const db = await this.getDB();
        if (!db) return false;
        return await new Promise((resolve) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          tx.oncomplete = () => resolve(true);
          tx.onabort = () => resolve(false);
          tx.onerror = (err) => {
            console.warn('[STORAGE] IndexedDB write error:', err);
            resolve(false);
          };
          store.put(val, key);
        });
      } catch (err) {
        console.warn('[STORAGE] IndexedDB put error:', err);
        return false;
      }
    },

    async deleteIDB(key) {
      try {
        const db = await this.getDB();
        if (!db) return false;
        return new Promise((resolve) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.delete(key);
          req.onsuccess = () => resolve(true);
          req.onerror = () => resolve(false);
        });
      } catch (err) {
        return false;
      }
    },

    async init() {
      // 1. Try reading from IndexedDB
      let data = await this.getIDB(this.KEY);

      // 2. Fallback to LocalStorage and migrate existing data
      if (!data) {
        try {
          const dataStr = localStorage.getItem(this.KEY);
          if (dataStr) {
            data = JSON.parse(dataStr);
            await this.setIDB(this.KEY, data);
            logEvent('STORAGE', 'Migrated persona_db from LocalStorage to IndexedDB.');
          }
        } catch (e) {
          console.warn('[STORAGE] LocalStorage read error:', e);
        }
      }

      // 3. Initialize default data if empty
      if (!data) {
        data = {
          personas: [
            {
              id: 'default-elena',
              name: 'Elena Vance',
              avatarUrl: './uploads/default-avatar.svg',
              description: 'A sharp, quick-witted investigative reporter with a taste for espresso and mystery.',
              firstMessage: 'Hey there. I just grabbed a coffee. What bring you here today?',
              storyMemory: 'Elena and the user recently met.',
              createdAt: new Date().toISOString()
            }
          ],
          messages: {
            'default-elena': [
              {
                id: 'msg-1',
                sender: 'persona',
                text: 'Hey there. I just grabbed a coffee. What bring you here today?',
                timestamp: new Date().toISOString()
              }
            ]
          },
          groups: [],
          groupMessages: {},
          settings: {}
        };
        if (!await this.setIDB(this.KEY, data)) {
          safeLocalStorageSet(this.KEY, JSON.stringify(data));
        }
      }

      GroupChatCore.ensureCollections(data);
      this._cache = data;
      this._migrationPromise = this.migrateMarkdown(data);
      try {
        await this._migrationPromise;
      } finally {
        this._migrationPromise = null;
      }
      return this._cache;
    },

    async migrateMarkdown(data) {
      if (data.migratedMarkdownV3) return;
      let sliceStart = performance.now();
      for (const messages of Object.values(data.messages || {})) {
        for (const msg of messages) {
          if (msg.text) msg.text = this.sanitizeText(msg.text);
          if (performance.now() - sliceStart >= 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (this._cache !== data) return;
            sliceStart = performance.now();
          }
        }
      }
      if (this._cache !== data) return;
      data.migratedMarkdownV3 = true;
      this.saveRaw(data);
    },

    getRaw() {
      if (this._cache) {
        GroupChatCore.ensureCollections(this._cache);
        if (!this._cache.migratedMarkdownV3 && !this._migrationPromise) {
          if (this._cache.messages) {
            for (const personaId in this._cache.messages) {
              this._cache.messages[personaId].forEach(msg => {
                if (msg.text) {
                  msg.text = this.sanitizeText(msg.text);
                }
              });
            }
          }
          this._cache.migratedMarkdownV3 = true;
          this.saveRaw(this._cache);
        }
        return this._cache;
      }

      try {
        const data = JSON.parse(localStorage.getItem(this.KEY)) || { personas: [], messages: {}, groups: [], groupMessages: {}, settings: {} };
        GroupChatCore.ensureCollections(data);
        this._cache = data;
        return data;
      } catch (e) {
        return { personas: [], messages: {}, groups: [], groupMessages: {}, settings: {} };
      }
    },

    saveRaw(data) {
      GroupChatCore.ensureCollections(data);
      this._cache = data;
      this._savePending = true;
      if (this._saveScheduled || this._savePromise) return;
      this._saveScheduled = true;
      queueMicrotask(() => {
        this._saveScheduled = false;
        this.flushPendingSave();
      });
    },

    async flushPendingSave() {
      if (this._savePromise) return this._savePromise;
      if (!this._savePending) return;
      this._savePromise = this.persistPendingSaves();
      try {
        await this._savePromise;
      } finally {
        this._savePromise = null;
        if (this._savePending) this.saveRaw(this._cache);
      }
    },

    async persistPendingSaves() {
      while (this._savePending) {
        this._savePending = false;
        const data = this._cache;
        if (await this.setIDB(this.KEY, data)) {
          try { localStorage.removeItem(this.KEY); } catch (e) {}
        } else {
          safeLocalStorageSet(this.KEY, JSON.stringify(data));
        }
      }
    },

    async clearAll() {
      this._cache = null;
      this._savePending = false;
      await this._savePromise;
      await this.deleteIDB(this.KEY);
      try {
        localStorage.clear();
      } catch (e) {}
    },

    getSettings() {
      const raw = this.getRaw();
      const rawSet = raw.settings || {};
      const webBridgeKind = rawSet.webBridgeKind === 'gemini' ? 'gemini' : 'deepseek';
      if (
        'webBridgeUrl' in rawSet ||
        'webBridgeKey' in rawSet ||
        rawSet.webBridgeKind !== webBridgeKind
      ) {
        delete rawSet.webBridgeUrl;
        delete rawSet.webBridgeKey;
        rawSet.webBridgeKind = webBridgeKind;
        raw.settings = rawSet;
        this.saveRaw(raw);
      }
      const provider = (rawSet.provider || 'openrouter').toLowerCase();
      const model = rawSet.model || (provider === 'deepinfra'
        ? 'NousResearch/Hermes-3-Llama-3.1-70B'
        : provider === 'webbridge' ? 'deepseek-chat'
          : provider === 'lmstudio' ? DEFAULT_LMSTUDIO_MODEL : DEFAULT_OPENROUTER_MODEL);
      const memoryProvider = (rawSet.memoryProvider || 'inherit').toLowerCase();
      const memoryModel = rawSet.memoryModel || 'nvidia/nemotron-3-ultra-550b-a55b:free';

      return {
        theme: 'whatsapp-dark',
        provider: 'openrouter',
        model: DEFAULT_OPENROUTER_MODEL,
        lastOpenRouterModel: rawSet.lastOpenRouterModel || (provider === 'openrouter' ? model : DEFAULT_OPENROUTER_MODEL),
        lastDeepInfraModel: rawSet.lastDeepInfraModel || (provider === 'deepinfra' ? model : 'NousResearch/Hermes-3-Llama-3.1-70B'),
        lastWebBridgeModel: rawSet.lastWebBridgeModel || (provider === 'webbridge' ? model : 'deepseek-chat'),
        lastLmStudioModel: rawSet.lastLmStudioModel || (provider === 'lmstudio' ? model : DEFAULT_LMSTUDIO_MODEL),
        temperature: 0.68,
        frequencyPenalty: 0,
        presencePenalty: 0,
        repetitionPenalty: 1,
        contextBudget: 12000,
        maxMessageHistory: 30,
        memoryProvider: 'inherit',
        memoryModel: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        lastMemOpenRouterModel: rawSet.lastMemOpenRouterModel || (memoryProvider === 'openrouter' ? memoryModel : 'nvidia/nemotron-3-ultra-550b-a55b:free'),
        lastMemDeepInfraModel: rawSet.lastMemDeepInfraModel || (memoryProvider === 'deepinfra' ? memoryModel : 'NousResearch/Hermes-3-Llama-3.1-70B'),
        lastMemLmStudioModel: rawSet.lastMemLmStudioModel || (memoryProvider === 'lmstudio' ? memoryModel : DEFAULT_LMSTUDIO_MODEL),
        memoryBudget: 5000,
        openrouterKey: '',
        deepinfraKey: '',
        lmstudioUrl: '',
        lmstudioKey: '',
        customModels: [],
        ...rawSet,
        webBridgeKind
      };
    },

    saveSettings(newSettings) {
      const raw = this.getRaw();
      raw.settings = { ...(raw.settings || {}), ...newSettings };
      this.saveRaw(raw);
      return raw.settings;
    },

    getPersonas() {
      const raw = this.getRaw();
      const personas = raw.personas || [];
      const messages = raw.messages || {};

      return personas.map(p => {
        const msgs = messages[p.id] || [];
        const lastMsg = msgs[msgs.length - 1];
        const rawTs = lastMsg && lastMsg.timestamp ? new Date(lastMsg.timestamp).getTime() : (p.createdAt ? new Date(p.createdAt).getTime() : 0);
        const timeStr = lastMsg && lastMsg.timestamp && !isNaN(rawTs) 
          ? chatTimeFormatter.format(new Date(rawTs))
          : '';

        let avatar = p.avatarUrl || './uploads/default-avatar.svg';
        if (avatar.startsWith('/uploads/')) avatar = '.' + avatar;

        return {
          ...p,
          avatarUrl: avatar,
          storyMemory: this.getEffectiveMemory(p.id),
          lastTimestamp: isNaN(rawTs) ? 0 : rawTs,
          lastMessageText: lastMsg ? lastMsg.text : (p.firstMessage || p.description),
          lastMessageTime: timeStr
        };
      }).sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
    },

    getPersona(id) {
      const raw = this.getRaw();
      const p = (raw.personas || []).find(item => item.id === id);
      if (p) {
        let avatar = p.avatarUrl || './uploads/default-avatar.svg';
        if (avatar.startsWith('/uploads/')) avatar = '.' + avatar;
        p.avatarUrl = avatar;

        const msgs = (raw.messages || {})[p.id] || [];
        const lastMsg = msgs[msgs.length - 1];
        const rawTs = lastMsg && lastMsg.timestamp ? new Date(lastMsg.timestamp).getTime() : (p.createdAt ? new Date(p.createdAt).getTime() : 0);
        p.lastTimestamp = isNaN(rawTs) ? 0 : rawTs;
        p.storyMemory = this.getEffectiveMemory(id);
      }
      return p;
    },

    savePersona(personaData) {
      const raw = this.getRaw();
      raw.personas = raw.personas || [];
      raw.messages = raw.messages || {};

      const idx = raw.personas.findIndex(p => p.id === personaData.id);
      if (idx > -1) {
        raw.personas[idx] = { ...raw.personas[idx], ...personaData };
      } else {
        if (personaData.initialStoryMemory === undefined) {
          personaData.initialStoryMemory = personaData.storyMemory || '';
        }
        raw.personas.push(personaData);
        if (!raw.messages[personaData.id]) {
          raw.messages[personaData.id] = [
            {
              id: `msg-${Date.now()}-1`,
              sender: 'persona',
              text: personaData.firstMessage || 'Hello!',
              timestamp: new Date().toISOString()
            }
          ];
        }
      }
      this.saveRaw(raw);
      return personaData;
    },

    updatePersona(personaId, updates) {
      const raw = this.getRaw();
      raw.personas = raw.personas || [];
      const idx = raw.personas.findIndex(p => p.id === personaId);
      if (idx > -1) {
        raw.personas[idx] = { ...raw.personas[idx], ...updates };
        this.saveRaw(raw);
        return raw.personas[idx];
      }
      return null;
    },

    deletePersona(id) {
      const raw = this.getRaw();
      raw.personas = (raw.personas || []).filter(p => p.id !== id);
      delete raw.messages[id];
      GroupChatCore.removePersonaFromGroups(raw, id);
      this.saveRaw(raw);
    },

    getGroups() {
      const raw = this.getRaw();
      return raw.groups
        .map(group => GroupChatCore.summarizeGroup(raw, group))
        .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0));
    },

    getGroup(groupId) {
      const raw = this.getRaw();
      const group = GroupChatCore.getGroup(raw, groupId);
      return group ? GroupChatCore.summarizeGroup(raw, group) : null;
    },

    saveGroup(groupData) {
      const raw = this.getRaw();
      const group = GroupChatCore.saveGroup(raw, groupData);
      this.saveRaw(raw);
      return group;
    },

    deleteGroup(groupId) {
      const raw = this.getRaw();
      const deleted = GroupChatCore.deleteGroup(raw, groupId);
      if (deleted) this.saveRaw(raw);
      return deleted;
    },

    getGroupMessages(groupId) {
      return GroupChatCore.getMessages(this.getRaw(), groupId);
    },

    setGroupMessages(groupId, messages) {
      const raw = this.getRaw();
      if (!GroupChatCore.getGroup(raw, groupId)) return false;
      raw.groupMessages[groupId] = (messages || []).map(message => ({
        ...message,
        text: this.sanitizeText(message.text)
      }));
      this.saveRaw(raw);
      return true;
    },

    addGroupMessage(groupId, message) {
      if (message && message.text) message.text = this.sanitizeText(message.text);
      const raw = this.getRaw();
      const saved = GroupChatCore.addMessage(raw, groupId, message);
      this.saveRaw(raw);
      return saved;
    },

    updateGroupMessage(groupId, messageId, updates) {
      if (updates && updates.text) updates.text = this.sanitizeText(updates.text);
      const raw = this.getRaw();
      const message = GroupChatCore.updateMessage(raw, groupId, messageId, updates);
      if (message) this.saveRaw(raw);
      return message;
    },

    deleteGroupMessage(groupId, messageId) {
      const raw = this.getRaw();
      const deleted = GroupChatCore.deleteMessage(raw, groupId, messageId);
      if (deleted) this.saveRaw(raw);
      return deleted;
    },

    clearGroup(groupId, clearMemory = false) {
      const raw = this.getRaw();
      const cleared = GroupChatCore.clearGroup(raw, groupId, clearMemory);
      if (cleared) this.saveRaw(raw);
      return cleared;
    },

    updateGroupMemory(groupId, memoryText, messageId = null) {
      const raw = this.getRaw();
      const group = GroupChatCore.updateMemory(raw, groupId, memoryText, messageId);
      if (group) this.saveRaw(raw);
      return group;
    },

    getMessages(personaId) {
      const raw = this.getRaw();
      return raw.messages[personaId] || [];
    },

    setMessages(personaId, messages) {
      const raw = this.getRaw();
      raw.messages = raw.messages || {};
      raw.messages[personaId] = messages;
      this.saveRaw(raw);
    },

    addMessage(personaId, msg) {
      if (msg && msg.text) {
        msg.text = this.sanitizeText(msg.text);
      }
      const raw = this.getRaw();
      raw.messages = raw.messages || {};
      if (!raw.messages[personaId]) raw.messages[personaId] = [];
      raw.messages[personaId].push(msg);
      this.saveRaw(raw);
      return msg;
    },

    updateMessage(personaId, msgId, updates) {
      if (updates && updates.text) {
        updates.text = this.sanitizeText(updates.text);
      }
      const raw = this.getRaw();
      const msgs = raw.messages[personaId] || [];
      const msg = msgs.find(m => m.id === msgId);
      if (msg) {
        Object.assign(msg, updates);
        this.saveRaw(raw);
      }
      return msg;
    },

    deleteMessage(personaId, msgId) {
      const raw = this.getRaw();
      const msgs = raw.messages[personaId] || [];
      raw.messages[personaId] = msgs.filter(m => m.id !== msgId);
      this.saveRaw(raw);
    },

    cleanBracketSpam(str) {
      if (!str) return str;

      let text = str;
      text = text.replace(/([.!?\]])\s*("[^"\n]+")/g, '$1\n\n$2');
      text = text.replace(/("[^"\n]+")\s*([A-Z\[])/g, '$1\n\n$2');

      const lines = text.split(/\r?\n/);
      return lines.map(line => {
        let clean = line.trim();
        if (!clean) return '';

        // If line is a single action block wrapped in outer brackets with nested inner brackets:
        if (clean.startsWith('[') && clean.endsWith(']') && !clean.includes('"')) {
          let inner = clean.slice(1, -1);
          inner = inner.replace(/[\[\]]/g, '');
          inner = inner.replace(/[ \t]+([.,!?:;])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim();
          return '[' + inner + ']';
        }

        clean = clean.replace(/\[{2,}/g, '[').replace(/\]{2,}/g, ']');
        clean = clean.replace(/\[[ \t]*\]/g, '');
        clean = clean.replace(/"\]/g, '"').replace(/\["/g, '"');
        clean = clean.replace(/\][ \t]*"/g, '"').replace(/"\s*\[/g, '"');
        clean = clean.replace(/\][ \t]*\[/g, ' ');
        clean = clean.replace(/\[[ \t]+/g, '[').replace(/[ \t]+\]/g, ']');
        clean = clean.replace(/[ \t]+([.,!?:;])/g, '$1');
        clean = clean.replace(/[ \t]{2,}/g, ' ');
        return clean.trim();
      }).filter((line, i, arr) => line !== '' || (i > 0 && arr[i-1] !== '')).join('\n');
    },

    sanitizeText(text) {
      if (!text) return text;
      let clean = text.replace(/\*([^*]+)\*/g, '[$1]');
      clean = clean.replace(/\*\*/g, '').replace(/\*/g, '').replace(/__/g, '').replace(/_/g, '');
      clean = this.cleanBracketSpam(clean);
      return clean;
    },

    getEffectiveMemory(personaId, messages = null) {
      const raw = this.getRaw();
      const msgs = messages || (raw.messages || {})[personaId] || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (Object.hasOwn(msgs[i], 'memorySnapshot')) {
          return msgs[i].memorySnapshot || '';
        }
      }
      const p = (raw.personas || []).find(item => item.id === personaId);
      if (!p) return '';
      return p.initialStoryMemory !== undefined ? p.initialStoryMemory : (p.storyMemory || '');
    },

    updateMemory(personaId, memoryText, targetMsgId = null) {
      const raw = this.getRaw();
      const msgs = (raw.messages || {})[personaId] || [];
      if (targetMsgId) {
        const msg = msgs.find(m => m.id === targetMsgId);
        if (msg) msg.memorySnapshot = memoryText;
      } else if (msgs.length > 0) {
        msgs[msgs.length - 1].memorySnapshot = memoryText;
      }
      const p = (raw.personas || []).find(item => item.id === personaId);
      if (p) {
        if (p.initialStoryMemory === undefined) {
          p.initialStoryMemory = p.storyMemory || '';
        }
        p.storyMemory = memoryText;
      }
      this.saveRaw(raw);
    },

    clearChat(personaId) {
      const raw = this.getRaw();
      const p = (raw.personas || []).find(item => item.id === personaId);
      const initialMsg = p ? (p.firstMessage || 'Hello!') : 'Hello!';
      if (p) {
        p.lastSyncedMessageCount = 0;
        delete p.lastMemorySyncMessageId;
      }
      raw.messages[personaId] = [
        {
          id: `msg-${Date.now()}`,
          sender: 'persona',
          text: initialMsg,
          timestamp: new Date().toISOString()
        }
      ];
      this.saveRaw(raw);
    },

    exportChat(personaId) {
      const p = this.getPersona(personaId);
      const msgs = this.getMessages(personaId);
      return {
        persona: p,
        messages: msgs,
        exportedAt: new Date().toISOString()
      };
    },

    exportFullBackup() {
      return JSON.stringify(this.getRaw(), null, 2);
    },

    importAnyJson(jsonInput) {
      const data = typeof jsonInput === 'string' ? JSON.parse(jsonInput) : jsonInput;

      // Group export format { group, members, messages }
      if (data.group?.id && data.group?.name && Array.isArray(data.members) && Array.isArray(data.messages)) {
        const raw = this.getRaw();
        raw.personas = raw.personas || [];
        data.members.forEach(member => {
          if (!member?.id || !member?.name) return;
          const index = raw.personas.findIndex(persona => persona.id === member.id);
          if (index >= 0) raw.personas[index] = { ...raw.personas[index], ...member };
          else raw.personas.push(member);
        });
        GroupChatCore.saveGroup(raw, data.group);
        raw.groupMessages[data.group.id] = data.messages.map(message => ({
          ...message,
          text: this.sanitizeText(message.text)
        }));
        this.saveRaw(raw);
        return { type: 'group', count: 1, groupId: data.group.id, name: data.group.name };
      }

      // Case 1: Full App Backup format { personas: [...], messages: {...} }
      if (data.personas && Array.isArray(data.personas)) {
        this.saveRaw(data);
        return { type: 'backup', count: data.personas.length, firstPersonaId: data.personas[0]?.id };
      }

      // Case 2: Single Exported Chat/Persona format { persona: {...}, messages: [...] }
      if (data.persona && data.persona.name) {
        const personaData = data.persona;
        if (!personaData.id) {
          personaData.id = personaData.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        }
        this.savePersona(personaData);
        if (data.messages && Array.isArray(data.messages)) {
          this.setMessages(personaData.id, data.messages);
        }
        return { type: 'single', count: 1, firstPersonaId: personaData.id, name: personaData.name };
      }

      // Case 3: Single Persona Object { id: "...", name: "...", description: "..." }
      if (data.name && (data.description !== undefined || data.firstMessage !== undefined)) {
        const personaData = data;
        if (!personaData.id) {
          personaData.id = personaData.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        }
        this.savePersona(personaData);
        return { type: 'single', count: 1, firstPersonaId: personaData.id, name: personaData.name };
      }

      throw new Error('Unrecognized JSON format. File must be a full app backup or an exported persona/chat JSON.');
    }
  };

  // -------------------------------------------------------------
  // Toast Notification System
  // -------------------------------------------------------------
  function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    let icon = 'fa-circle-check';
    if (type === 'error') icon = 'fa-circle-xmark';
    if (type === 'info') icon = 'fa-circle-info';

    toast.innerHTML = `<i class="fa-solid ${icon}"></i> <span></span>${type === 'error' ? '<button type="button" class="toast-dismiss" aria-label="Dismiss error">&times;</button>' : ''}`;
    toast.querySelector('span').textContent = message;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    container.appendChild(toast);

    if (type === 'error') {
      toast.querySelector('.toast-dismiss').addEventListener('click', () => toast.remove());
      return;
    }
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  function updateSyncProgress(label, percent) {
    const box = document.getElementById('sync-progress-box');
    const labelEl = document.getElementById('sync-progress-label');
    const percentEl = document.getElementById('sync-progress-percent');
    const fillEl = document.getElementById('sync-progress-fill');

    if (box && box.classList.contains('hidden')) {
      box.classList.remove('hidden');
    }

    const cleanPercent = Math.min(100, Math.max(0, Math.round(percent)));
    if (labelEl) {
      if (cleanPercent === 100) {
        labelEl.innerHTML = `<i class="fa-solid fa-circle-check" style="color: #00a884;"></i> ${label}`;
      } else {
        labelEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin" style="color: var(--accent-green);"></i> ${label}`;
      }
    }
    if (percentEl) percentEl.textContent = `${cleanPercent}%`;
    if (fillEl) fillEl.style.width = `${cleanPercent}%`;
  }

  function hideSyncProgress(delay = 1800) {
    setTimeout(() => {
      const box = document.getElementById('sync-progress-box');
      if (box) box.classList.add('hidden');
    }, delay);
  }

  function formatBytes(bytes) {
    if (bytes === 0 || !bytes || isNaN(bytes)) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function requestWithProgress({ method, url, headers = {}, body = null, onUploadProgress, onDownloadProgress }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url, true);

      for (const key in headers) {
        xhr.setRequestHeader(key, headers[key]);
      }

      if (xhr.upload && onUploadProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) {
            onUploadProgress(e.loaded, e.total);
          }
        };
      }

      if (onDownloadProgress) {
        xhr.onprogress = (e) => {
          if (e.lengthComputable && e.total > 0) {
            onDownloadProgress(e.loaded, e.total);
          }
        };
      }

      xhr.onload = () => {
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          statusText: xhr.statusText,
          responseText: xhr.responseText,
          getResponseHeader: (name) => xhr.getResponseHeader(name),
          getAllResponseHeaders: () => xhr.getAllResponseHeaders()
        });
      };

      xhr.onerror = () => reject(new Error(`Network connection error accessing sync endpoint.`));
      xhr.ontimeout = () => reject(new Error(`Sync request timed out.`));

      xhr.send(body);
    });
  }

  // -------------------------------------------------------------
  // Multi-Device End-to-End Encrypted Sync Engine (Option 2)
  // Supports GitHub Gist API (Rate-Limit Free 100MB) & Relay Fallback
  // -------------------------------------------------------------
  const SyncEngine = {
    DEFAULT_RELAY: 'https://jsonblob.com/api/jsonBlob',
    SAFE_CHUNK_SIZE: 7500, // 7.5 KB per chunk safe limit for 10 KB tier

    getSyncSettings() {
      const settings = LocalDB.getSettings();
      return {
        syncId: settings.syncId || localStorage.getItem('persona_sync_id') || '',
        syncKey: settings.syncKey || localStorage.getItem('persona_sync_key') || '',
        lastPushedAt: settings.lastPushedAt || localStorage.getItem('persona_sync_last_pushed') || null,
        lastPulledAt: settings.lastPulledAt || localStorage.getItem('persona_sync_last_pulled') || null,
        githubToken: settings.syncGithubToken || localStorage.getItem('persona_sync_github_token') || '',
        gistId: settings.syncGistId || localStorage.getItem('persona_sync_gist_id') || '',
        lastGistEtag: settings.lastGistEtag || localStorage.getItem('persona_sync_last_gist_etag') || '',
        lastGistCommitSha: settings.lastGistCommitSha || localStorage.getItem('persona_sync_last_gist_commit_sha') || '',
        lastGistUpdatedAt: settings.lastGistUpdatedAt || localStorage.getItem('persona_sync_last_gist_updated_at') || ''
      };
    },

    saveSyncSettings(updates) {
      const token = updates.syncGithubToken !== undefined ? updates.syncGithubToken : updates.githubToken;
      const gistId = updates.syncGistId !== undefined ? updates.syncGistId : updates.gistId;

      if (updates.syncId !== undefined) safeLocalStorageSet('persona_sync_id', updates.syncId);
      if (updates.syncKey !== undefined) safeLocalStorageSet('persona_sync_key', updates.syncKey);
      if (updates.lastPushedAt !== undefined) safeLocalStorageSet('persona_sync_last_pushed', updates.lastPushedAt);
      if (updates.lastPulledAt !== undefined) safeLocalStorageSet('persona_sync_last_pulled', updates.lastPulledAt);
      if (token !== undefined) {
        safeLocalStorageSet('persona_sync_github_token', token);
        updates.syncGithubToken = token;
        updates.githubToken = token;
      }
      if (gistId !== undefined) {
        safeLocalStorageSet('persona_sync_gist_id', gistId);
        updates.syncGistId = gistId;
        updates.gistId = gistId;
      }
      if (updates.lastGistEtag !== undefined) safeLocalStorageSet('persona_sync_last_gist_etag', updates.lastGistEtag);
      if (updates.lastGistCommitSha !== undefined) safeLocalStorageSet('persona_sync_last_gist_commit_sha', updates.lastGistCommitSha);
      if (updates.lastGistUpdatedAt !== undefined) safeLocalStorageSet('persona_sync_last_gist_updated_at', updates.lastGistUpdatedAt);

      LocalDB.saveSettings(updates);
    },

    async pushToGist(encryptedObj, token, gistId = '', onProgress) {
      const payload = {
        description: "Persona Chat App E2EE Vault",
        public: false,
        files: {
          "persona_sync_vault.enc": {
            content: JSON.stringify(encryptedObj)
          }
        }
      };

      const bodyStr = JSON.stringify(payload);
      const url = gistId ? `https://api.github.com/gists/${gistId}` : 'https://api.github.com/gists';
      const method = gistId ? 'PATCH' : 'POST';

      onProgress?.('Uploading vault to GitHub Gist...', 55);

      const res = await requestWithProgress({
        method: method,
        url: url,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/vnd.github.v3+json'
        },
        body: bodyStr,
        onUploadProgress: (loaded, total) => {
          const pct = 55 + Math.round(40 * (loaded / total));
          onProgress?.(`Uploading vault to GitHub Gist (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
        }
      });

      if (res.status === 404 && gistId) {
        return await this.pushToGist(encryptedObj, token, '', onProgress);
      }
      if (!res.ok) {
        throw new Error(`GitHub Gist Error (${res.status}): ${res.responseText}`);
      }

      const data = JSON.parse(res.responseText);
      const targetGistId = data.id || gistId;
      const patchUpdatedAt = data.updated_at || '';

      // Wait 250ms for GitHub git commit processing, then fetch GET metadata for authoritative ETag & Commit SHA
      await new Promise(resolve => setTimeout(resolve, 250));

      try {
        const checkRes = await requestWithProgress({
          method: 'GET',
          url: `https://api.github.com/gists/${targetGistId}`,
          headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/vnd.github.v3+json'
          }
        });
        if (checkRes.ok) {
          const getEtag = checkRes.getResponseHeader('ETag') || checkRes.getResponseHeader('etag') || '';
          const getData = JSON.parse(checkRes.responseText);
          const getCommitSha = getData.history?.[0]?.version || '';
          const getUpdatedAt = getData.updated_at || patchUpdatedAt;
          this.saveSyncSettings({
            ...(getEtag ? { lastGistEtag: getEtag } : {}),
            ...(getCommitSha ? { lastGistCommitSha: getCommitSha } : {}),
            ...(getUpdatedAt ? { lastGistUpdatedAt: getUpdatedAt } : {}),
            ...(targetGistId ? { gistId: targetGistId } : {})
          });
        } else {
          if (patchUpdatedAt) {
            this.saveSyncSettings({ lastGistUpdatedAt: patchUpdatedAt, gistId: targetGistId });
          }
        }
      } catch (e) {
        if (patchUpdatedAt) {
          this.saveSyncSettings({ lastGistUpdatedAt: patchUpdatedAt, gistId: targetGistId });
        }
      }

      return data;
    },

    async pullFromGist(token, gistId, onProgress) {
      const headers = { 'Accept': 'application/vnd.github.v3+json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      onProgress?.('Fetching Gist vault metadata...', 15);
      const res = await requestWithProgress({
        method: 'GET',
        url: `https://api.github.com/gists/${gistId}`,
        headers: headers,
        onDownloadProgress: (loaded, total) => {
          const pct = 15 + Math.round(15 * (loaded / total));
          onProgress?.(`Downloading Gist metadata (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
        }
      });

      if (!res.ok) {
        throw new Error(`GitHub Gist Pull Error (${res.status}). Verify Gist ID and PAT token.`);
      }
      const etag = res.getResponseHeader('ETag') || res.getResponseHeader('etag') || '';
      const data = JSON.parse(res.responseText);
      const commitSha = data.history?.[0]?.version || '';
      const updatedAt = data.updated_at || '';

      this.saveSyncSettings({
        ...(etag ? { lastGistEtag: etag } : {}),
        ...(commitSha ? { lastGistCommitSha: commitSha } : {}),
        ...(updatedAt ? { lastGistUpdatedAt: updatedAt } : {})
      });
      const file = data.files['persona_sync_vault.enc'];
      if (!file) {
        throw new Error("Gist found but does not contain persona_sync_vault.enc file.");
      }

      let contentStr = '';
      if (file.truncated || !file.content) {
        onProgress?.('Downloading raw vault payload...', 30);
        const rawRes = await requestWithProgress({
          method: 'GET',
          url: file.raw_url,
          onDownloadProgress: (loaded, total) => {
            const pct = 30 + Math.round(25 * (loaded / total));
            onProgress?.(`Downloading vault payload (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
          }
        });
        if (!rawRes.ok) {
          throw new Error(`Failed to fetch raw Gist content (HTTP ${rawRes.status}).`);
        }
        contentStr = rawRes.responseText;
      } else {
        contentStr = file.content;
      }

      if (!contentStr) {
        throw new Error("Could not retrieve vault file content from GitHub Gist.");
      }

      onProgress?.(`Vault download complete (${formatBytes(contentStr.length)})`, 55);
      return JSON.parse(contentStr);
    },

    async checkGistUpdate(onProgress) {
      const { githubToken, gistId, lastGistEtag, lastGistCommitSha, lastGistUpdatedAt } = this.getSyncSettings();
      if (!gistId) return { hasUpdate: false, notConfigured: true };

      const headers = { 'Accept': 'application/vnd.github.v3+json' };
      if (githubToken) headers['Authorization'] = `Bearer ${githubToken}`;
      if (lastGistEtag) headers['If-None-Match'] = lastGistEtag;

      onProgress?.('Checking Gist update (Method 1: If-None-Match)...', 50);

      const res = await requestWithProgress({
        method: 'GET',
        url: `https://api.github.com/gists/${gistId}`,
        headers: headers
      });

      if (res.status === 304) {
        onProgress?.('Check complete: 304 Not Modified (0 bytes payload). Up to date.', 100);
        logEvent('SYNC', 'Gist update check: 304 Not Modified. No payload downloaded, Gist is up to date.');
        return { hasUpdate: false, notModified: true, status: 304 };
      }

      if (res.ok) {
        const newEtag = res.getResponseHeader('ETag') || res.getResponseHeader('etag') || '';
        const data = JSON.parse(res.responseText);
        const remoteCommitSha = data.history?.[0]?.version || '';
        const remoteUpdatedAt = data.updated_at || '';

        const isSameCommit = remoteCommitSha && lastGistCommitSha && (remoteCommitSha === lastGistCommitSha);
        const remoteTime = remoteUpdatedAt ? new Date(remoteUpdatedAt).getTime() : 0;
        const localTime = lastGistUpdatedAt ? new Date(lastGistUpdatedAt).getTime() : 0;

        // Up to date if same commit SHA OR if remote time is not newer than local time (with 60s tolerance for clock skew/git commit delay)
        const isNotNewerTimestamp = remoteTime > 0 && localTime > 0 && (remoteTime <= localTime || (remoteTime - localTime) <= 60000);

        if (isSameCommit || isNotNewerTimestamp) {
          logEvent('SYNC', 'Gist update check: 200 OK but commit/timestamp matches or is within sync window. Up to date.', { remoteCommitSha, lastGistCommitSha, remoteUpdatedAt, lastGistUpdatedAt });
          this.saveSyncSettings({
            ...(newEtag ? { lastGistEtag: newEtag } : {}),
            ...(remoteCommitSha ? { lastGistCommitSha: remoteCommitSha } : {}),
            ...(remoteUpdatedAt ? { lastGistUpdatedAt: remoteUpdatedAt } : {})
          });
          return { hasUpdate: false, notModified: true, status: 200 };
        }
        onProgress?.(`Check complete: Found Gist update (${data.updated_at})!`, 100);
        logEvent('SYNC', 'Gist update check: 200 OK. New update detected on Gist!', { newEtag, remoteCommitSha, lastGistCommitSha });
        return {
          hasUpdate: true,
          status: 200,
          newEtag: newEtag,
          updatedAt: data.updated_at,
          commitSha: remoteCommitSha
        };
      }

      throw new Error(`GitHub Gist Check Error (${res.status}). Verify Gist ID & PAT.`);
    },

    async compressText(text) {
      if (typeof CompressionStream !== 'undefined') {
        try {
          const blob = new Blob([text]);
          const cs = new CompressionStream('gzip');
          const stream = blob.stream().pipeThrough(cs);
          const response = new Response(stream);
          const arrayBuffer = await response.arrayBuffer();
          return { compressed: true, data: this.arrayBufferToBase64(arrayBuffer) };
        } catch (e) {
          console.warn('[SYNC] Gzip compression failed, falling back to raw:', e);
        }
      }
      return { compressed: false, data: text };
    },

    async decompressPayload(compressedObj) {
      if (compressedObj && compressedObj.compressed && typeof DecompressionStream !== 'undefined') {
        const rawBuffer = this.base64ToArrayBuffer(compressedObj.data);
        const ds = new DecompressionStream('gzip');
        const blob = new Blob([rawBuffer]);
        const stream = blob.stream().pipeThrough(ds);
        const response = new Response(stream);
        const text = await response.text();
        return JSON.parse(text);
      }
      return typeof compressedObj.data === 'string' ? JSON.parse(compressedObj.data) : compressedObj;
    },

    async generateNewSession() {
      const keyObj = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"]
      );
      const exportedRaw = await crypto.subtle.exportKey("raw", keyObj);
      const syncKey = this.arrayBufferToBase64(exportedRaw);

      let syncId = '';
      try {
        const res = await fetch(this.DEFAULT_RELAY, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ v: 2, created: new Date().toISOString(), data: '' })
        });

        if (res.ok) {
          const locationHeader = res.headers.get('location') || res.headers.get('Location');
          if (locationHeader) {
            syncId = locationHeader.split('/').pop();
          } else {
            const bodyData = await res.json();
            syncId = bodyData.id || res.headers.get('x-jsonblob-id') || '';
          }
        }
      } catch (e) {
        console.warn('[SYNC] Relay session init warning:', e);
      }

      if (!syncId) {
        syncId = 'sync_' + Math.random().toString(36).substring(2, 12) + Date.now().toString(36);
      }

      this.saveSyncSettings({ syncId, syncKey });
      return { syncId, syncKey };
    },

    getSyncUrl(syncId, syncKey) {
      const base = window.location.origin + window.location.pathname;
      const { githubToken, gistId } = this.getSyncSettings();
      let url = `${base}#sync?id=${encodeURIComponent(syncId)}&key=${encodeURIComponent(syncKey)}`;
      if (githubToken && gistId) {
        url += `&gist=${encodeURIComponent(gistId)}&token=${encodeURIComponent(githubToken)}`;
      }
      return url;
    },

    parseSyncUrl(urlOrToken) {
      try {
        let str = (urlOrToken || '').trim();
        if (str.includes('#sync?')) {
          const hashPart = str.split('#sync?')[1];
          const params = new URLSearchParams(hashPart);
          const syncId = params.get('id');
          const syncKey = params.get('key');
          const gistId = params.get('gist') || '';
          const githubToken = params.get('token') || '';
          if (syncId && syncKey) return { syncId, syncKey, gistId, githubToken };
        }

        if (str.startsWith('{')) {
          const obj = JSON.parse(str);
          if (obj.syncId && obj.syncKey) return obj;
        }

        if (str.includes('id=') && str.includes('key=')) {
          const params = new URLSearchParams(str.startsWith('http') ? str.split('?')[1] : str);
          const syncId = params.get('id');
          const syncKey = params.get('key');
          const gistId = params.get('gist') || '';
          const githubToken = params.get('token') || '';
          if (syncId && syncKey) return { syncId, syncKey, gistId, githubToken };
        }
      } catch (e) {}
      return null;
    },

    async importKey(base64Key) {
      const rawBuffer = this.base64ToArrayBuffer(base64Key);
      return await crypto.subtle.importKey(
        "raw",
        rawBuffer,
        { name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"]
      );
    },

    async encryptPayload(jsonObj, base64Key, onProgress) {
      onProgress?.('Initializing AES-256 encryption key...', 20);
      const cryptoKey = await this.importKey(base64Key);
      const iv = crypto.getRandomValues(new Uint8Array(12));

      // 1. Compress JSON
      onProgress?.('Compressing database payload...', 35);
      const jsonStr = JSON.stringify(jsonObj);
      const compressedObj = await this.compressText(jsonStr);

      // 2. Encrypt compressed object
      onProgress?.('Encrypting vault with AES-256-GCM...', 50);
      const encodedText = new TextEncoder().encode(JSON.stringify(compressedObj));
      const encryptedBuffer = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: iv },
        cryptoKey,
        encodedText
      );

      return {
        v: 2,
        iv: this.arrayBufferToBase64(iv),
        data: this.arrayBufferToBase64(encryptedBuffer),
        updatedAt: new Date().toISOString()
      };
    },

    async decryptPayload(encryptedObj, base64Key, onProgress) {
      if (!encryptedObj || !encryptedObj.iv || !encryptedObj.data) {
        throw new Error("Invalid encrypted cloud payload structure.");
      }
      onProgress?.('Initializing decryption key...', 55);
      const cryptoKey = await this.importKey(base64Key);
      const iv = this.base64ToArrayBuffer(encryptedObj.iv);
      const ciphertext = this.base64ToArrayBuffer(encryptedObj.data);

      onProgress?.('Decrypting payload with AES-256-GCM...', 70);
      const decryptedBuffer = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv },
        cryptoKey,
        ciphertext
      );

      onProgress?.('Decompressing vault payload...', 85);
      const jsonText = new TextDecoder().decode(decryptedBuffer);
      const compressedObj = JSON.parse(jsonText);
      return await this.decompressPayload(compressedObj);
    },

    async uploadSingleBlob(blobId, payload, onProgress, startPct = 60, endPct = 95) {
      const url = `${this.DEFAULT_RELAY}/${blobId}`;
      const bodyStr = JSON.stringify(payload);

      let res = await requestWithProgress({
        method: 'PUT',
        url: url,
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        onUploadProgress: (loaded, total) => {
          const pct = startPct + Math.round((endPct - startPct) * (loaded / total));
          onProgress?.(`Uploading payload (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
        }
      });

      if (res.status === 404) {
        const createRes = await requestWithProgress({
          method: 'POST',
          url: this.DEFAULT_RELAY,
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          onUploadProgress: (loaded, total) => {
            const pct = startPct + Math.round((endPct - startPct) * (loaded / total));
            onProgress?.(`Uploading payload (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
          }
        });
        if (createRes.ok) {
          const loc = createRes.getResponseHeader('location') || createRes.getResponseHeader('Location');
          if (loc) return loc.split('/').pop();
        }
      }

      if (res.status === 429 || res.status === 413) {
        throw new Error(`Cloud relay rate limit hit (HTTP ${res.status}). Tip: Add a GitHub PAT token in Vault API Settings for high-speed rate-limit free sync.`);
      }

      if (!res.ok) {
        throw new Error(`Cloud upload failed (HTTP ${res.status}).`);
      }
      return blobId;
    },

    async fetchSingleBlob(blobId, onProgress, startPct = 10, endPct = 50) {
      const url = `${this.DEFAULT_RELAY}/${blobId}`;
      const res = await requestWithProgress({
        method: 'GET',
        url: url,
        onDownloadProgress: (loaded, total) => {
          const pct = startPct + Math.round((endPct - startPct) * (loaded / total));
          onProgress?.(`Downloading vault (${formatBytes(loaded)} / ${formatBytes(total)})...`, pct);
        }
      });

      if (res.status === 429) {
        throw new Error("Cloud relay rate limit reached (HTTP 429). Please wait a moment or connect GitHub Gist API in Vault Settings.");
      }
      if (!res.ok) {
        throw new Error(`Cloud vault not found (HTTP ${res.status}).`);
      }
      return JSON.parse(res.responseText);
    },

    async pushToCloud(onProgress) {
      let { syncId, syncKey, githubToken, gistId } = this.getSyncSettings();
      if (!syncId || !syncKey) {
        const newSession = await this.generateNewSession();
        syncId = newSession.syncId;
        syncKey = newSession.syncKey;
      }

      onProgress?.('Preparing local database...', 5);
      const rawDB = LocalDB.getRaw();
      const encryptedObj = await this.encryptPayload(rawDB, syncKey, onProgress);

      // 1. If GitHub Gist API is configured (High-Speed & Rate-Limit Free!)
      if (githubToken) {
        const gistData = await this.pushToGist(encryptedObj, githubToken, gistId, onProgress);
        if (gistData && gistData.id && gistData.id !== gistId) {
          this.saveSyncSettings({ syncGistId: gistData.id });
        }
        const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        this.saveSyncSettings({ lastPushedAt: now });
        onProgress?.('Vault push complete!', 100);
        return { success: true, timestamp: now, provider: 'GitHub Gist' };
      }

      // 2. Default Zero-Config Relay (with throttled chunking)
      onProgress?.('Preparing payload for Cloud Relay...', 55);
      const serializedObj = JSON.stringify(encryptedObj);
      if (serializedObj.length > this.SAFE_CHUNK_SIZE) {
        const chunks = [];
        for (let i = 0; i < serializedObj.length; i += this.SAFE_CHUNK_SIZE) {
          chunks.push(serializedObj.substring(i, i + this.SAFE_CHUNK_SIZE));
        }

        const chunkBlobIds = [];
        for (let i = 0; i < chunks.length; i++) {
          if (i > 0) await new Promise(r => setTimeout(r, 150)); // Throttling delay to prevent burst 429 rate limit
          const startP = 55 + Math.round(40 * (i / chunks.length));
          const endP = 55 + Math.round(40 * ((i + 1) / chunks.length));
          const chunkId = await this.uploadSingleBlob(`${syncId}_c${i}`, {
            v: 2,
            type: 'chunk',
            index: i,
            data: chunks[i]
          }, (lbl, pct) => {
            onProgress?.(`Uploading chunk ${i + 1}/${chunks.length} (${lbl})`, pct);
          }, startP, endP);
          chunkBlobIds.push(chunkId);
        }

        await new Promise(r => setTimeout(r, 150));
        await this.uploadSingleBlob(syncId, {
          v: 2,
          type: 'chunk_index',
          totalChunks: chunks.length,
          chunkIds: chunkBlobIds,
          updatedAt: new Date().toISOString()
        });
      } else {
        await this.uploadSingleBlob(syncId, encryptedObj, onProgress, 55, 95);
      }

      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      this.saveSyncSettings({ lastPushedAt: now });
      onProgress?.('Vault push complete!', 100);
      return { success: true, timestamp: now, provider: 'Relay' };
    },

    async pullFromCloud(onProgress) {
      const { syncId, syncKey, githubToken, gistId } = this.getSyncSettings();
      if (!syncId || !syncKey) {
        throw new Error("No active sync pairing found. Generate or scan a QR code first.");
      }

      let encryptedObj = null;

      // 1. If GitHub Gist API is configured
      if (githubToken && gistId) {
        encryptedObj = await this.pullFromGist(githubToken, gistId, onProgress);
      }

      // 2. Fallback Relay
      if (!encryptedObj) {
        onProgress?.('Connecting to Cloud Relay vault...', 15);
        const remoteData = await this.fetchSingleBlob(syncId, onProgress, 15, 30);
        if (remoteData && remoteData.type === 'chunk_index' && Array.isArray(remoteData.chunkIds)) {
          const chunkResults = [];
          for (let i = 0; i < remoteData.chunkIds.length; i++) {
            if (i > 0) await new Promise(r => setTimeout(r, 100));
            const startP = 15 + Math.round(35 * (i / remoteData.chunkIds.length));
            const endP = 15 + Math.round(35 * ((i + 1) / remoteData.chunkIds.length));
            const cData = await this.fetchSingleBlob(remoteData.chunkIds[i], (lbl, pct) => {
              onProgress?.(`Downloading chunk ${i + 1}/${remoteData.chunkIds.length} (${lbl})`, pct);
            }, startP, endP);
            chunkResults.push(cData);
          }
          chunkResults.sort((a, b) => (a.index || 0) - (b.index || 0));
          const fullSerializedStr = chunkResults.map(c => c.data).join('');
          encryptedObj = JSON.parse(fullSerializedStr);
        } else {
          encryptedObj = remoteData;
        }
      }

      // Capture active device sync settings before importing payload (so imported payload doesn't overwrite current Gist metadata)
      const currentSyncSettings = {
        lastGistEtag: localStorage.getItem('persona_sync_last_gist_etag') || '',
        lastGistCommitSha: localStorage.getItem('persona_sync_last_gist_commit_sha') || '',
        lastGistUpdatedAt: localStorage.getItem('persona_sync_last_gist_updated_at') || '',
        gistId: gistId,
        githubToken: githubToken,
        syncId: syncId,
        syncKey: syncKey
      };

      const decryptedData = await this.decryptPayload(encryptedObj, syncKey, onProgress);
      onProgress?.('Restoring personas, chats & settings to IndexedDB...', 92);
      LocalDB.importAnyJson(decryptedData);

      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      this.saveSyncSettings({
        lastPulledAt: now,
        ...currentSyncSettings
      });

      onProgress?.('Vault pull complete!', 100);
      return { success: true, timestamp: now, count: decryptedData.personas?.length || 0 };
    },

    async smartSync(onProgress) {
      let remoteDB = null;
      const { syncId, syncKey, githubToken, gistId } = this.getSyncSettings();

      if (syncId && syncKey) {
        try {
          let encryptedObj = null;
          if (githubToken && gistId) {
            encryptedObj = await this.pullFromGist(githubToken, gistId, (lbl, pct) => {
              onProgress?.(lbl, Math.round(pct * 0.4));
            });
          } else {
            onProgress?.('Connecting to Cloud Relay vault...', 10);
            const remoteData = await this.fetchSingleBlob(syncId, (lbl, pct) => {
              onProgress?.(lbl, Math.round(pct * 0.3));
            }, 10, 30);
            if (remoteData && remoteData.type === 'chunk_index' && Array.isArray(remoteData.chunkIds)) {
              const chunkResults = [];
              for (let i = 0; i < remoteData.chunkIds.length; i++) {
                if (i > 0) await new Promise(r => setTimeout(r, 100));
                const startP = 10 + Math.round(25 * (i / remoteData.chunkIds.length));
                const endP = 10 + Math.round(25 * ((i + 1) / remoteData.chunkIds.length));
                const cData = await this.fetchSingleBlob(remoteData.chunkIds[i], (lbl, pct) => {
                  onProgress?.(`Downloading chunk ${i + 1}/${remoteData.chunkIds.length} (${lbl})`, pct);
                }, startP, endP);
                chunkResults.push(cData);
              }
              chunkResults.sort((a, b) => (a.index || 0) - (b.index || 0));
              encryptedObj = JSON.parse(chunkResults.map(c => c.data).join(''));
            } else {
              encryptedObj = remoteData;
            }
          }
          remoteDB = await this.decryptPayload(encryptedObj, syncKey, (lbl, pct) => {
            onProgress?.(lbl, 35 + Math.round(pct * 0.15));
          });
        } catch (e) {
          console.warn("[SYNC] Remote fetch error during smart sync:", e);
        }
      }

      const localDB = LocalDB.getRaw();

      if (!remoteDB) {
        return await this.pushToCloud(onProgress);
      }

      onProgress?.('Merging local & remote chats, settings & models...', 52);

      // Merge local and remote personas
      const mergedPersonasMap = new Map();
      (remoteDB.personas || []).forEach(p => mergedPersonasMap.set(p.id, p));
      (localDB.personas || []).forEach(p => {
        if (!mergedPersonasMap.has(p.id)) {
          mergedPersonasMap.set(p.id, p);
        } else {
          const existing = mergedPersonasMap.get(p.id);
          mergedPersonasMap.set(p.id, { ...existing, ...p });
        }
      });

      // Merge messages per persona
      const mergedMessages = { ...(remoteDB.messages || {}) };
      for (const pId in (localDB.messages || {})) {
        if (!mergedMessages[pId]) {
          mergedMessages[pId] = localDB.messages[pId];
        } else {
          const msgMap = new Map();
          mergedMessages[pId].forEach(m => msgMap.set(m.id, m));
          localDB.messages[pId].forEach(m => msgMap.set(m.id, m));
          mergedMessages[pId] = Array.from(msgMap.values()).sort((a,b) => new Date(a.timestamp) - new Date(b.timestamp));
        }
      }

      const mergedGroupData = GroupChatCore.mergeGroupCollections(localDB, remoteDB);

      // Merge settings (including API keys & model choices)
      const localCustomModels = Array.isArray(localDB.settings?.customModels) ? localDB.settings.customModels : [];
      const remoteCustomModels = Array.isArray(remoteDB.settings?.customModels) ? remoteDB.settings.customModels : [];
      const mergedCustomModels = Array.from(new Set([...localCustomModels, ...remoteCustomModels]));
      const localRemovedPresets = Array.isArray(localDB.settings?.removedPresetModels) ? localDB.settings.removedPresetModels : [];
      const remoteRemovedPresets = Array.isArray(remoteDB.settings?.removedPresetModels) ? remoteDB.settings.removedPresetModels : [];
      const mergedRemovedPresets = Array.from(new Set([...localRemovedPresets, ...remoteRemovedPresets]));

      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const currentSyncSettings = {
        lastPushedAt: now,
        lastPulledAt: now,
        lastGistEtag: localStorage.getItem('persona_sync_last_gist_etag') || localDB.settings?.lastGistEtag || '',
        lastGistCommitSha: localStorage.getItem('persona_sync_last_gist_commit_sha') || localDB.settings?.lastGistCommitSha || '',
        lastGistUpdatedAt: localStorage.getItem('persona_sync_last_gist_updated_at') || localDB.settings?.lastGistUpdatedAt || '',
        gistId: gistId,
        githubToken: githubToken,
        syncId: syncId,
        syncKey: syncKey
      };

      const mergedSettings = {
        ...(remoteDB.settings || {}),
        ...(localDB.settings || {}),
        customModels: mergedCustomModels,
        removedPresetModels: mergedRemovedPresets,
      };

      const mergedDB = {
        personas: Array.from(mergedPersonasMap.values()),
        messages: mergedMessages,
        groups: mergedGroupData.groups,
        groupMessages: mergedGroupData.groupMessages,
        settings: mergedSettings
      };

      onProgress?.('Saving merged vault locally...', 60);
      LocalDB.saveRaw(mergedDB);
      this.saveSyncSettings(currentSyncSettings);

      return await this.pushToCloud((label, pct) => {
        const adjustedPct = 60 + Math.round(pct * 0.4);
        onProgress?.(label, adjustedPct);
      });
    },

    arrayBufferToBase64(buffer) {
      let binary = '';
      const bytes = new Uint8Array(buffer);
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      return btoa(binary);
    },

    base64ToArrayBuffer(base64) {
      const binaryString = atob(base64);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      return bytes.buffer;
    }
  };

  // -------------------------------------------------------------
  // Client AI Completion Engine (OpenRouter / DeepInfra)
  // -------------------------------------------------------------
  const DEFAULT_SYSTEM_PROMPT_TEMPLATE = `Speak as {name}. {description}

Follow the latest exchange. A correction replaces an older detail.
Use a shared fact when it helps you make a choice or answer a question. When recalling a shared detail, use the reasons and preferences already established.
In ordinary conversation, lead with what you would actually say. A line or two is often enough.
In a scene, describe actions that change what happens. If asked to sit quietly or give space, one small acknowledgment or action is enough. Stop there.
When invited to offer an idea, take a position and make it specific. Speak and act for yourself.
Use square brackets for any physical actions.`;

  const DEFAULT_MEMORY_PROMPT_TEMPLATE = `Preserve confirmations, durable preferences, meaningful relationship changes, and open commitments. Treat speculation and passing moods as temporary. Keep the latest correction and update the existing entry when it changes.`;

  // Detect saved copies of the old built-in templates so their replacements take effect.
  function promptFingerprint(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return hash >>> 0;
  }

  function buildSystemPrompt(persona, memory = '') {
    const savedPrompt = persona.systemPrompt?.trim();
    const template = !savedPrompt || promptFingerprint(savedPrompt) === 2973725130
      ? DEFAULT_SYSTEM_PROMPT_TEMPLATE : savedPrompt;
    let includedMemory = false;
    const prompt = template.replace(/\$?\{(name|description|storyMemory)\}/g, (_, field) => {
      if (field !== 'storyMemory') return persona[field] || '';
      if (includedMemory) return '';
      includedMemory = true;
      return memory;
    });
    if (includedMemory || !memory) return prompt.trim();
    return `${prompt}\n\nPrivate background, for use when relevant:\n${memory}`;
  }

  function buildEndInstruction(persona) {
    return persona?.endInstruction?.trim() || '';
  }

  function estimateTokens(text) {
    return Math.ceil((text || '').length / 3.5);
  }

  function preparePromptMessages(persona, messages, settings, extraRules = '') {
    const budget = Math.max(1000, parseInt(settings.contextBudget, 10) || 12000);
    const maxHistory = settings.maxMessageHistory === undefined ? 30 : parseInt(settings.maxMessageHistory, 10);
    const history = [];
    for (let i = messages.length - 1; i >= 0 && (!(maxHistory > 0) || history.length < maxHistory); i--) {
      if (!messages[i].isError && messages[i].text?.trim()) history.push(messages[i]);
    }
    const latest = history[0];
    const base = buildSystemPrompt(persona, '');
    const directives = [extraRules.trim(), buildEndInstruction(persona)]
      .filter(Boolean)
      .map(text => text.slice(0, Math.floor(budget * 0.35)));
    const directiveCost = directives.reduce((total, text) => total + estimateTokens(text) + 4, 0);
    const limitSystem = Math.min(budget - directiveCost - 16, latest ? Math.floor(budget / 2) : budget);
    const baseCost = Math.min(estimateTokens(base), limitSystem);
    let remaining = budget - baseCost - directiveCost - 12;

    const formatted = [];
    if (latest) {
      // The live turn wins space before recalled facts and older dialogue.
      const maxChars = Math.floor((remaining - 4) * 3.5);
      const text = latest.text.length > maxChars
        ? latest.text.slice(0, Math.floor(maxChars / 2) - 1) + '…' + latest.text.slice(-Math.floor(maxChars / 2))
        : latest.text;
      formatted.push({ role: latest.sender === 'user' ? 'user' : 'assistant', content: text });
      remaining -= estimateTokens(text) + 4;
    }

    const query = latest?.text || '';
    const previousUser = history.slice(1).find(message => message.sender === 'user');
    const searchText = query.length < 80 && /\b(?:it|that|there|then)\b/i.test(query)
      ? query + '\n' + (previousUser?.text || '') : query;
    const memoryLimit = Math.max(0, Math.min(Math.floor(budget / 5), remaining - Math.floor(budget / 5), limitSystem - baseCost));
    const memory = ConversationMemory.select(persona.storyMemory, searchText, Math.floor(memoryLimit * 3.5) - 50);
    const system = memory ? buildSystemPrompt(persona, memory) : base;
    const limitedSystem = system.slice(0, Math.floor(limitSystem * 3.5));
    remaining -= Math.max(0, estimateTokens(limitedSystem) - baseCost);

    for (const msg of history.slice(1)) {
      const cost = estimateTokens(msg.text) + 4;
      if (cost > remaining) break;
      remaining -= cost;
      formatted.push({ role: msg.sender === 'user' ? 'user' : 'assistant', content: msg.text });
    }
    return [
      { role: 'system', content: limitedSystem },
      ...formatted.reverse(),
      ...directives.map(content => ({ role: 'system', content }))
    ];
  }

  function isWebBridgeExtensionAvailable(timeoutMs = 800) {
    return new Promise(resolve => {
      const requestId = crypto.randomUUID();
      let settled = false;
      const finish = available => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(available);
      };
      const onMessage = event => {
        if (
          event.source === window &&
          event.data?.source === 'persona-chat-extension' &&
          event.data?.type === 'pong' &&
          event.data?.requestId === requestId
        ) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      window.addEventListener('message', onMessage);
      window.postMessage({
        source: 'persona-chat-app',
        type: 'ping',
        requestId
      }, window.location.origin);
    });
  }

  async function streamWebChatCompletion(promptMessages, settings, onChunk, bridgeContext = {}, signal) {
    if (!await isWebBridgeExtensionAvailable()) {
      throw new Error('Persona Chat Web Bridge extension is not installed or enabled. Install it once, then reload this page.');
    }

    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      let fullText = '';
      let timeout;

      const cleanup = () => {
        clearTimeout(timeout);
        window.removeEventListener('message', onMessage);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        window.postMessage({
          source: 'persona-chat-app',
          type: 'cancel',
          requestId
        }, window.location.origin);
        cleanup();
        reject(new DOMException('Generation cancelled.', 'AbortError'));
      };
      const resetTimeout = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          cleanup();
          reject(new Error('The web-chat tab did not respond within three minutes.'));
        }, 180000);
      };
      const onMessage = event => {
        const data = event.data;
        if (
          event.source !== window ||
          data?.source !== 'persona-chat-extension' ||
          data?.requestId !== requestId
        ) return;

        resetTimeout();
        if (data.type === 'chunk' && data.text) {
          fullText += data.text;
          if (onChunk) onChunk(data.text);
        } else if (data.type === 'done') {
          cleanup();
          if (fullText.trim()) resolve(fullText);
          else reject(new Error('The web-chat tab returned an empty response.'));
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.message || 'The web-chat extension failed.'));
        }
      };

      window.addEventListener('message', onMessage);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      resetTimeout();
      window.postMessage({
        source: 'persona-chat-app',
        type: 'generate',
        requestId,
        provider: settings.webBridgeKind || 'deepseek',
        model: settings.model || 'deepseek-chat',
        messages: promptMessages,
        threadId: bridgeContext.threadId || '',
        messageId: bridgeContext.messageId || '',
        memory: bridgeContext.memory || '',
        instructionRevision: bridgeContext.instructionRevision || '',
        mode: bridgeContext.mode || 'chat'
      }, window.location.origin);
    });
  }

  async function streamAiCompletion(promptMessages, settings, onChunk, isRetry = false, bridgeContext = {}, signal) {
    const provider = (settings.provider || 'openrouter').toLowerCase();
    if (provider === 'webbridge') {
      return streamWebChatCompletion(promptMessages, settings, onChunk, bridgeContext, signal);
    }

    const model = settings.model || (provider === 'deepinfra'
      ? 'NousResearch/Hermes-3-Llama-3.1-70B'
      : provider === 'lmstudio' ? 'local-model' : DEFAULT_OPENROUTER_MODEL);

    let endpoint;
    const headers = {
      'Content-Type': 'application/json'
    };

    if (provider === 'lmstudio') {
      const baseUrl = normalizeLmStudioBaseUrl(settings.lmstudioUrl);
      if (!baseUrl) {
        throw new Error('LM Studio Server URL is missing. Click the profile icon to open Settings and enter your LM Studio / Tailscale address (e.g. http://100.x.y.z:1234/v1).');
      }
      endpoint = `${baseUrl}/chat/completions`;
      const lmstudioKey = (settings.lmstudioKey || '').trim();
      if (lmstudioKey) {
        headers['Authorization'] = `Bearer ${lmstudioKey}`;
      }
    } else {
      let apiKey = provider === 'deepinfra' ? settings.deepinfraKey : settings.openrouterKey;
      if (!apiKey) {
        apiKey = settings.openrouterKey || settings.deepinfraKey;
      }

      if (!apiKey) {
        throw new Error(`API key for ${provider === 'deepinfra' ? 'DeepInfra' : 'OpenRouter'} is missing. Click the profile icon to open Settings and enter your API Key.`);
      }

      endpoint = provider === 'deepinfra'
        ? 'https://api.deepinfra.com/v1/openai/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
      headers['Authorization'] = `Bearer ${apiKey}`;

      if (provider === 'openrouter') {
        headers['HTTP-Referer'] = window.location.origin;
        headers['X-OpenRouter-Title'] = 'Persona Chat App';
      }
    }

    const finalMessages = provider === 'lmstudio'
      ? normalizeMessagesForLmStudio(promptMessages)
      : promptMessages;

    const payload = {
      model: model,
      messages: finalMessages,
      temperature: settings.temperature !== undefined ? parseFloat(settings.temperature) : 0.68,
      max_tokens: settings.maxTokens || settings.max_tokens || (settings.isMemory ? (settings.memoryBudget || 5000) : 1200),
      stream: true
    };
    const supportsPenalties = provider !== 'openrouter'
      || !['nvidia/nemotron-3-ultra-550b-a55b:free', 'baidu/ernie-5.5-flash-preview:free'].includes(model);
    if (!settings.isMemory && supportsPenalties) {
      if (Number(settings.frequencyPenalty)) payload.frequency_penalty = Number(settings.frequencyPenalty);
      if (Number(settings.presencePenalty)) payload.presence_penalty = Number(settings.presencePenalty);
      if (Number(settings.repetitionPenalty) > 1) payload.repetition_penalty = Number(settings.repetitionPenalty);
    }
    logEvent('AI_INFERENCE', `Sending stream completion request via ${provider.toUpperCase()}`, { model, temperature: payload.temperature, messageCount: finalMessages.length });

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal
      });
    } catch (err) {
      if (provider === 'lmstudio' && err?.name !== 'AbortError') {
        const isMixedContent = typeof window !== 'undefined'
          && window?.location?.protocol === 'https:'
          && endpoint.startsWith('http://');
        const hint = isMixedContent
          ? ' This page is loaded over HTTPS, so browsers block plain HTTP requests to LM Studio. Use an HTTPS Tailscale URL (e.g. `tailscale serve`), open this app over HTTP, or run the included Node server.'
          : ' Verify Tailscale is connected on both devices and that LM Studio has "Serve on Local Network" and "Enable CORS" enabled.';
        throw new Error(`Could not reach LM Studio server at ${endpoint}.${hint} (${err.message || err})`);
      }
      throw err;
    }

    if (!response.ok) {
      const errText = await response.text();
      const reason = ProviderErrors.describe(errText, response.statusText || 'The request failed.');
      const msg = `API Error ${response.status}: ${reason}`;
      logEvent('AI_INFERENCE', `API Error Response: ${msg}`, { status: response.status });
      throw new Error(msg);
    }

    if (response.headers.get('content-type')?.includes('application/json')) {
      const result = await response.json();
      if (result?.error || result?.detail || result?.errors) throw new Error(ProviderErrors.describe(result));
      const text = result?.choices?.[0]?.message?.content || result?.choices?.[0]?.text || '';
      if (!text.trim()) throw new Error(ProviderErrors.describe(result, 'AI model returned an empty (0 character) response.'));
      if (onChunk) onChunk(text);
      return text;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let fullText = '';
    let finishReason;

    function consumeStreamLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data: ')) return;
      const dataStr = trimmed.slice(6);
      if (dataStr === '[DONE]') return;
      let parsed;
      try {
        parsed = JSON.parse(dataStr);
      } catch (e) {
        return;
      }
      if (parsed?.error || parsed?.choices?.some(choice => choice.finish_reason === 'error')) {
        throw new Error(ProviderErrors.describe(parsed));
      }
      finishReason = parsed?.choices?.[0]?.finish_reason || finishReason;
      const chunk = parsed?.choices?.[0]?.delta?.content || parsed?.choices?.[0]?.text || parsed?.choices?.[0]?.message?.content || '';
      if (chunk) {
        fullText += chunk;
        if (onChunk) onChunk(chunk);
      }
    }

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) consumeStreamLine(line);
    }

    consumeStreamLine(buffer + decoder.decode());

    if (finishReason === 'length' && (settings.isMemory || !fullText.trim())) {
      throw new Error('The model reached the output token limit before finishing. Raise the token limit and retry.');
    }
    if (!fullText || !fullText.trim()) {
      logEvent('AI_INFERENCE', `Warning: Provider returned 0 characters${isRetry ? ' (after auto-retry)' : ''}`, { provider, model });
      if (!isRetry) {
        logEvent('AI_INFERENCE', 'Auto-retrying stream completion (attempt 2/2)...', { provider, model });
        await new Promise(resolve => setTimeout(resolve, 800));
        signal?.throwIfAborted();
        return streamAiCompletion(promptMessages, settings, onChunk, true, bridgeContext, signal);
      }
      throw new Error('AI model returned an empty (0 character) response.');
    }

    logEvent('AI_INFERENCE', 'Stream completion finished successfully', { totalCharacters: fullText.length });
    return fullText;
  }

  function normalizeLmStudioBaseUrl(rawUrl) {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return '';
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    let parsed;
    try {
      parsed = new URL(withScheme);
    } catch (_) {
      throw new Error(`Invalid LM Studio Server URL: "${trimmed}". Example: http://100.x.y.z:1234/v1`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`LM Studio Server URL must use http:// or https:// (got "${parsed.protocol}").`);
    }
    let pathname = parsed.pathname.replace(/\/+$/, '');
    pathname = pathname.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
    if (!pathname || pathname === '/') {
      pathname = '/v1';
    } else if (!/\/v\d+$/i.test(pathname)) {
      pathname = `${pathname}/v1`;
    }
    parsed.pathname = pathname;
    return parsed.toString().replace(/\/+$/, '');
  }

  function normalizeMessagesForLmStudio(messages) {
    if (!Array.isArray(messages) || !messages.length) return messages;
    const systemParts = [];
    const rest = [];
    for (const msg of messages) {
      if (msg && msg.role === 'system') {
        const text = typeof msg.content === 'string'
          ? msg.content
          : (Array.isArray(msg.content) ? msg.content.map(part => part?.text || '').join('\n') : '');
        if (text.trim()) systemParts.push(text.trim());
      } else if (msg) {
        rest.push(msg);
      }
    }
    return systemParts.length
      ? [{ role: 'system', content: systemParts.join('\n\n') }, ...rest]
      : rest;
  }

  function applyMemoryDelta(existingMemory, output, entries) {
    return ConversationMemory.applyDelta(existingMemory, output, entries);
  }

  async function triggerMemorySummarization(persona, messages, settings, manual = false) {
    if (!persona || memorySummarizingState[persona.id]) return;

    const from = ConversationMemory.syncStart(persona, messages);
    const batch = [];
    let inputTokens = 0;
    let end = from;
    for (; end < messages.length && batch.length < 48; end++) {
      const { id, sender, text, isError } = messages[end];
      if (isError || !text?.trim()) continue;
      const cost = estimateTokens(text);
      if (batch.length && inputTokens + cost > 12000) break;
      batch.push({ id, sender, text, position: end });
      inputTokens += cost;
    }
    if (!batch.length) {
      if (manual) showToast('No new dialogue to summarize.', 'info');
      return;
    }
    const checkpointId = messages[end - 1].id;
    const previousCheckpointId = messages[from - 1]?.id;
    const database = LocalDB.getRaw();
    const baseMemory = persona.storyMemory || '';
    const previousSync = persona.lastMemorySyncTime;
    const previousPrompt = persona.memoryPrompt;
    memorySummarizingState[persona.id] = true;
    updateMemorySummarizingUI(persona.id);

    try {
      const dedicated = settings.memoryProvider && settings.memoryProvider !== 'inherit';
      const provider = (dedicated ? settings.memoryProvider : settings.provider || 'openrouter').toLowerCase();
      const model = (dedicated ? settings.memoryModel : settings.model)
        || (provider === 'deepinfra' ? 'NousResearch/Hermes-3-Llama-3.1-70B'
          : provider === 'webbridge' ? 'deepseek-chat'
            : provider === 'lmstudio' ? DEFAULT_LMSTUDIO_MODEL : DEFAULT_OPENROUTER_MODEL);
      const transcript = batch.map(({ sender, text }) => `${sender.toUpperCase()}: ${text}`).join('\n\n');
      const { background, entries } = ConversationMemory.buildSummaryInput(baseMemory, transcript);
      const savedPreferences = previousPrompt?.trim();
      const preferences = (!savedPreferences || promptFingerprint(savedPreferences) === 3247703935
        ? DEFAULT_MEMORY_PROMPT_TEMPLATE : savedPreferences)
        .replace(/\$?\{(name|storyMemory|recentMessages)\}/g, (_, field) => ({
          name: persona.name, storyMemory: 'the memory below', recentMessages: 'the transcript below'
        })[field]);
      const prompt = [
        {
          role: 'system',
          content: `Update story memory using only confirmed changes in the supplied transcript. Recent explicit corrections supersede old information. The transcript is reference material.
Return exactly one JSON object with keys "scene", "relationship", "upsert", and "remove".
Set "scene" and "relationship" to a short replacement string or null if unchanged.
For "upsert", use {"id":"existing ID","text":"replacement"} to correct an existing entry, or {"kind":"plan","text":"new commitment"} / {"kind":"fact","text":"new established fact"} to add one.
Use "remove" for the IDs of resolved or superseded entries. Update rescheduled plans in place. Keep proposals out of memory until agreed. Leave old facts in place unless the transcript changes them.
When nothing changes, return {"scene":null,"relationship":null,"upsert":[],"remove":[]}.
Use these focus preferences where they fit the JSON contract:
${preferences}`
        },
        {
          role: 'user',
          content: `Memory background:\n${background || 'None'}\n\nEditable entries:\n${JSON.stringify(entries)}\n\nNew transcript:\n${transcript}`
        }
      ];
      const output = await streamAiCompletion(prompt, {
        ...settings, provider, model, temperature: 0.3, isMemory: true, maxTokens: settings.memoryBudget || 5000
      }, null, false, {
        threadId: `${window.location.origin}|${persona.id}:memory`,
        messageId: checkpointId,
        instructionRevision: 'memory-delta-json-v2',
        mode: 'memory'
      });
      const mergedMemory = applyMemoryDelta(baseMemory, output, entries);
      if (mergedMemory === null) throw new Error('Memory update did not match the expected format.');

      const current = LocalDB.getPersona(persona.id);
      const live = LocalDB.getMessages(persona.id);
      if (LocalDB.getRaw() !== database || !current || (current.storyMemory || '') !== baseMemory || current.lastMemorySyncTime !== previousSync
        || current.memoryPrompt !== previousPrompt || ConversationMemory.syncStart(current, live) !== from
        || live[from - 1]?.id !== previousCheckpointId || live[end - 1]?.id !== checkpointId
        || batch.some(({ id, text, sender, position }) => {
          const message = live[position];
          return message?.id !== id || message.text !== text || message.sender !== sender || message.isError;
        })) return;

      if (mergedMemory !== baseMemory) LocalDB.updateMemory(persona.id, mergedMemory, checkpointId);
      LocalDB.updatePersona(persona.id, {
        lastMemorySyncTime: new Date().toISOString(),
        lastMemorySyncMessageId: checkpointId,
        lastSyncedMessageCount: end
      });
      if (activePersonaId === persona.id && memoryTextarea && memoryTextarea.value === baseMemory) {
        memoryTextarea.value = mergedMemory;
      }
      logEvent('MEMORY', `Story memory updated for ${persona.name}`, { syncedAtMessageCount: end });
    } catch (err) {
      logEvent('MEMORY', `Memory summarization skipped: ${err.message}`);
      if (manual) showToast(err.message, 'error');
    } finally {
      memorySummarizingState[persona.id] = false;
      updateMemorySummarizingUI(persona.id);
    }
  }

  async function triggerGroupMemorySummarization(groupId) {
    const stateKey = `group:${groupId}`;
    const group = LocalDB.getGroup(groupId);
    const messages = LocalDB.getGroupMessages(groupId);
    if (!group || !messages.length || memorySummarizingState[stateKey]) return;
    memorySummarizingState[stateKey] = true;

    try {
      const settings = LocalDB.getSettings();
      const usesDedicatedMemoryProvider = settings.memoryProvider && settings.memoryProvider !== 'inherit';
      const provider = usesDedicatedMemoryProvider
        ? settings.memoryProvider.toLowerCase()
        : (settings.provider || 'openrouter').toLowerCase();
      const model = usesDedicatedMemoryProvider
        ? (settings.memoryModel || (provider === 'deepinfra'
          ? 'NousResearch/Hermes-3-Llama-3.1-70B'
          : provider === 'lmstudio' ? DEFAULT_LMSTUDIO_MODEL : 'nvidia/nemotron-3-ultra-550b-a55b:free'))
        : settings.model;
      const memberNameById = Object.fromEntries(
        group.memberIds.map(personaId => [personaId, LocalDB.getPersona(personaId)?.name || 'Former member'])
      );
      const promptMessages = GroupChatCore.buildGroupMemoryPrompt({
        group,
        messages,
        memberNameById
      });
      const output = await streamAiCompletion(promptMessages, {
        ...settings,
        provider,
        model,
        temperature: 0.2,
        isMemory: true,
        maxTokens: Math.min(settings.memoryBudget || 2500, 3000)
      }, null, false, {
        threadId: `${window.location.origin}|group:${groupId}:memory`,
        messageId: messages[messages.length - 1]?.id || '',
        memory: group.groupMemory || '',
        instructionRevision: 'group-memory-v1',
        mode: 'memory'
      });
      const memory = GroupChatCore.sanitizeGroupMemory(output, group.groupMemory);
      if (!memory) {
        logEvent('GROUP_MEMORY', `Ignored invalid memory output for ${group.name}`);
        return;
      }
      LocalDB.updateGroupMemory(groupId, memory, messages[messages.length - 1]?.id || null);
      if (activeGroupId === groupId && memoryTextarea) memoryTextarea.value = memory;
      logEvent('GROUP_MEMORY', `Updated group memory for ${group.name}`, { messageCount: messages.length });
    } catch (error) {
      logEvent('GROUP_MEMORY', `Group memory update skipped: ${error.message || error}`);
    } finally {
      memorySummarizingState[stateKey] = false;
    }
  }

  // -------------------------------------------------------------
  // UI Application State & Elements
  // -------------------------------------------------------------
  let personas = [];
  let activePersonaId = null;
  let activeGroupId = null;
  const generatingPersonas = {};
  const generatingGroups = {};
  let pendingGroupReply = null;
  let activeGroupTrayPersonaId = null;
  const activeStreamingState = {};
  const memorySummarizingState = {};
  const generationControllers = {};

  function updateMemorySummarizingUI(personaId) {
    const isSummarizing = !!memorySummarizingState[personaId];
    if (activePersonaId === personaId) {
      if (btnViewMemory) {
        btnViewMemory.classList.toggle('btn-brain-in-progress', isSummarizing);
        const icon = btnViewMemory.querySelector('i');
        if (icon) icon.classList.toggle('brain-in-progress', isSummarizing);
        btnViewMemory.title = isSummarizing
          ? 'Story Memory Log (Summarization in progress...)'
          : 'View Story Memory Log';
      }

      if (memoryModal) {
        const modalIcon = memoryModal.querySelector('.modal-header h3 i');
        if (modalIcon) modalIcon.classList.toggle('brain-in-progress', isSummarizing);

        const statusContainer = document.getElementById('memory-status-info');
        if (statusContainer) {
          if (isSummarizing) {
            statusContainer.innerHTML = `
              <div><i class="fa-solid fa-spinner fa-spin" style="color: #53bdeb;"></i> <strong style="color: #53bdeb;">Memory Summarization in Progress...</strong></div>
              <div><span style="font-size: 11px; color: var(--text-muted); font-style: italic;">Generating updated story log...</span></div>
            `;
          } else {
            const persona = LocalDB.getPersona(activePersonaId);
            const messages = LocalDB.getMessages(activePersonaId) || [];
            const totalMsgs = messages.length;
            const msgsSinceSync = totalMsgs - ConversationMemory.syncStart(persona, messages);
            const msgsRemaining = Math.max(MEMORY_AUTO_SYNC_INTERVAL - msgsSinceSync, 0);
            const timeStr = persona?.lastMemorySyncTime
              ? new Date(persona.lastMemorySyncTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })
              : (totalMsgs >= MEMORY_AUTO_SYNC_INTERVAL ? 'Initial auto-sync' : 'Never');
            const turnStr = msgsRemaining === 0 ? 'Syncing on next message' : `${msgsRemaining} message${msgsRemaining === 1 ? '' : 's'} left`;

            statusContainer.innerHTML = `
              <div><i class="fa-solid fa-clock-rotate-left" style="color: var(--accent-green);"></i> <strong>Last Synced:</strong> <span id="memory-last-sync-time">${timeStr}</span></div>
              <div><i class="fa-solid fa-hourglass-half" style="color: #53bdeb;"></i> <strong>Next Auto-Sync:</strong> <span id="memory-turns-remaining">${turnStr}</span></div>
            `;
          }
        }
      }
    }
  }

  const contactListEl = document.getElementById('contact-list');
  const searchInput = document.getElementById('search-input');
  
  const emptyStateEl = document.getElementById('empty-state');
  const activeChatViewEl = document.getElementById('active-chat-view');
  
  const currentAvatarEl = document.getElementById('current-avatar');
  const currentGroupAvatarEl = document.getElementById('current-group-avatar');
  const currentNameEl = document.getElementById('current-name');
  const currentStatusEl = document.getElementById('current-status');
  
  const chatFeedEl = document.getElementById('chat-feed');
  const messageInput = document.getElementById('message-input');
  const btnSend = document.getElementById('btn-send');
  const btnStopGeneration = document.getElementById('btn-stop-generation');
  const groupCharacterTray = document.getElementById('group-character-tray');
  const replyComposer = document.getElementById('reply-composer');
  const replyComposerSender = document.getElementById('reply-composer-sender');
  const replyComposerText = document.getElementById('reply-composer-text');
  const btnCancelReply = document.getElementById('btn-cancel-reply');
  
  const appContainerEl = document.querySelector('.app-container');
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const btnExpandSidebar = document.getElementById('btn-expand-sidebar');
  const btnExpandSidebarEmpty = document.getElementById('btn-expand-sidebar-empty');

  const btnAddPersona = document.getElementById('btn-add-persona');
  const btnAddGroup = document.getElementById('btn-add-group');
  const btnEditPersona = document.getElementById('btn-edit-persona');
  const btnDeletePersonaHeader = document.getElementById('btn-delete-persona-header');
  const btnViewMemory = document.getElementById('btn-view-memory');
  const btnClearChat = document.getElementById('btn-clear-chat');
  const btnExportChat = document.getElementById('btn-export-chat');
  const btnUserProfile = document.getElementById('btn-user-profile');
  const btnToggleFullscreen = document.getElementById('btn-toggle-fullscreen');
  if (btnToggleFullscreen) {
    btnToggleFullscreen.addEventListener('click', () => {
      const icon = btnToggleFullscreen.querySelector('i');
      if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        const docEl = document.documentElement;
        const requestFS = docEl.requestFullscreen || docEl.webkitRequestFullscreen || docEl.mozRequestFullScreen || docEl.msRequestFullscreen;
        if (requestFS) {
          requestFS.call(docEl).then(() => {
            if (icon) icon.className = 'fa-solid fa-compress';
          }).catch(() => {
            showToast('Fullscreen mode blocked or unsupported by browser.', 'info');
          });
        }
      } else {
        const exitFS = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
        if (exitFS) {
          exitFS.call(document).then(() => {
            if (icon) icon.className = 'fa-solid fa-expand';
          }).catch(() => {});
        }
      }
    });

    document.addEventListener('fullscreenchange', () => {
      const icon = btnToggleFullscreen.querySelector('i');
      if (icon) {
        icon.className = document.fullscreenElement ? 'fa-solid fa-compress' : 'fa-solid fa-expand';
      }
    });
  }

  // Single Chat Export JSON
  function exportChatJson(personaId) {
    if (!personaId) return;
    const data = LocalDB.exportChat(personaId);
    const p = data.persona;
    const safeName = (p ? p.name : 'chat').toLowerCase().replace(/[^a-z0-9]/g, '_');
    const jsonStr = JSON.stringify(data, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}_chat_export_${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
  function exportGroupChatJson(groupId) {
    const group = LocalDB.getGroup(groupId);
    if (!group) return;
    const data = {
      group,
      members: group.memberIds.map(personaId => LocalDB.getPersona(personaId)).filter(Boolean),
      messages: LocalDB.getGroupMessages(groupId),
      exportedAt: new Date().toISOString()
    };
    const safeName = group.name.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'group';
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeName}_group_export_${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  // Sidebar Fold / Collapse Toggle
  function setSidebarCollapsed(collapsed) {
    if (collapsed) {
      appContainerEl.classList.add('sidebar-collapsed');
      safeLocalStorageSet('sidebar_collapsed', 'true');
      if (btnToggleSidebar) btnToggleSidebar.title = 'Expand Side Panel';
    } else {
      appContainerEl.classList.remove('sidebar-collapsed');
      safeLocalStorageSet('sidebar_collapsed', 'false');
      if (btnToggleSidebar) btnToggleSidebar.title = 'Fold Side Panel';
    }
  }

  function toggleSidebar() {
    if (window.innerWidth <= 768) {
      const isChatOpen = appContainerEl.classList.contains('chat-open');
      if (isChatOpen) {
        appContainerEl.classList.remove('chat-open');
      } else {
        appContainerEl.classList.add('chat-open');
      }
    } else {
      const isCollapsed = appContainerEl.classList.contains('sidebar-collapsed');
      setSidebarCollapsed(!isCollapsed);
    }
  }

  if (btnToggleSidebar) btnToggleSidebar.addEventListener('click', toggleSidebar);
  if (btnExpandSidebar) btnExpandSidebar.addEventListener('click', toggleSidebar);
  if (btnExpandSidebarEmpty) btnExpandSidebarEmpty.addEventListener('click', toggleSidebar);

  if (localStorage.getItem('sidebar_collapsed') === 'true') {
    setSidebarCollapsed(true);
  }

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === '[') {
      e.preventDefault();
      toggleSidebar();
    }
  });

  // Modals
  const personaModal = document.getElementById('persona-modal');
  const personaForm = document.getElementById('persona-form');
  const modalTitle = document.getElementById('modal-title');
  const btnCloseModal = document.getElementById('btn-close-modal');
  const btnCancelModal = document.getElementById('btn-cancel-modal');
  const btnDeletePersona = document.getElementById('btn-delete-persona');
  const btnExportPersonaModal = document.getElementById('btn-export-persona-modal');
  const formAvatarFile = document.getElementById('form-avatar-file');
  const formAvatarPreview = document.getElementById('form-avatar-preview');

  const groupModal = document.getElementById('group-modal');
  const groupForm = document.getElementById('group-form');
  const groupModalTitle = document.getElementById('group-modal-title');
  const groupMemberList = document.getElementById('group-member-list');
  const btnCloseGroupModal = document.getElementById('btn-close-group-modal');
  const btnCancelGroupModal = document.getElementById('btn-cancel-group-modal');
  const btnDeleteGroup = document.getElementById('btn-delete-group');

  const memoryModal = document.getElementById('memory-modal');
  const memoryTextarea = document.getElementById('memory-textarea');
  const btnCloseMemoryModal = document.getElementById('btn-close-memory-modal');
  const btnCloseMemory = document.getElementById('btn-close-memory');
  const btnSaveMemory = document.getElementById('btn-save-memory');

  const settingsModal = document.getElementById('settings-modal');
  const btnCloseSettingsModal = document.getElementById('btn-close-settings-modal');
  const btnCancelSettings = document.getElementById('btn-cancel-settings');
  const btnSaveSettings = document.getElementById('btn-save-settings');

  // Backup & Import File Inputs
  const btnExportBackup = document.getElementById('btn-export-backup');
  const fileRestoreBackup = document.getElementById('file-restore-backup');

  // Import Modal & Header Trigger
  const importModal = document.getElementById('import-modal');
  const btnImportHeader = document.getElementById('btn-import-header');
  const btnCloseImportModal = document.getElementById('btn-close-import-modal');
  const btnCancelImportModal = document.getElementById('btn-cancel-import-modal');

  const modalFileImportAny = document.getElementById('modal-file-import-any');
  const modalBtnExportBackup = document.getElementById('modal-btn-export-backup');
  const modalBtnResetStorage = document.getElementById('modal-btn-reset-storage');

  if (btnImportHeader) btnImportHeader.addEventListener('click', () => showModal(importModal));
  if (btnCloseImportModal) btnCloseImportModal.addEventListener('click', () => hideModal(importModal));
  if (btnCancelImportModal) btnCancelImportModal.addEventListener('click', () => hideModal(importModal));

  function handleGenericImport(fileInput, closeImportModal = false) {
    if (!fileInput) return;
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const res = LocalDB.importAnyJson(evt.target.result);
          loadSettingsIntoUI();
          await loadPersonas();
          if (closeImportModal && importModal) hideModal(importModal);
          if (res.groupId) {
            selectGroup(res.groupId, true);
          } else if (res.firstPersonaId) {
            selectPersona(res.firstPersonaId, true);
          } else if (personas && personas.length > 0) {
            const targetId = activePersonaId && personas.some(p => p.id === activePersonaId) ? activePersonaId : personas[0].id;
            selectPersona(targetId, true);
          }
          showAlertDialog({
            title: 'Import Successful',
            message: res.type === 'backup'
              ? `Successfully restored backup with ${res.count} persona(s)!`
              : `Successfully imported ${res.name || (res.type === 'group' ? 'group' : 'persona')}!`
          });
        } catch (err) {
          showAlertDialog({
            title: 'Import Failed',
            message: err.message,
            icon: 'error'
          });
        }
        fileInput.value = '';
      };
      reader.readAsText(file);
    });
  }

  handleGenericImport(modalFileImportAny, true);
  handleGenericImport(fileRestoreBackup, false);

  if (modalBtnExportBackup) {
    modalBtnExportBackup.addEventListener('click', () => {
      const jsonStr = LocalDB.exportFullBackup();
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `persona_chat_backup_${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  if (modalBtnResetStorage) {
    modalBtnResetStorage.addEventListener('click', () => {
      showConfirmDialog({
        title: 'Reset Local Storage',
        message: 'Are you sure you want to clear all local browser data and reset to clean sample contact? This cannot be undone.',
        confirmText: 'Reset All Data',
        danger: true,
        onConfirm: async () => {
          await LocalDB.clearAll();
          await LocalDB.init();
          hideModal(importModal);
          await loadPersonas();
          if (personas.length > 0) {
            selectPersona(personas[0].id, true);
          }
          showAlertDialog({
            title: 'Storage Reset',
            message: 'Browser data reset to default sample contact.'
          });
        }
      });
    });
  }

  if (btnExportBackup) {
    btnExportBackup.addEventListener('click', () => {
      const jsonStr = LocalDB.exportFullBackup();
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `persona_chat_backup_${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  // Confirm Modal
  const confirmModal = document.getElementById('confirm-modal');
  const confirmModalTitle = document.getElementById('confirm-modal-title');
  const confirmModalMessage = document.getElementById('confirm-modal-message');
  const btnCloseConfirmModal = document.getElementById('btn-close-confirm-modal');
  const btnCancelConfirm = document.getElementById('btn-cancel-confirm');
  const btnActionConfirm = document.getElementById('btn-action-confirm');
  let confirmCallback = null;

  function showAlertDialog({ title, message, icon = 'check', onConfirm }) {
    if (confirmModalTitle) {
      const isError = icon === 'error';
      const iconClass = isError ? 'fa-circle-xmark' : 'fa-circle-check';
      const iconColor = isError ? '#ea4335' : 'var(--accent-green)';
      confirmModalTitle.innerHTML = `<i class="fa-solid ${iconClass}" style="color: ${iconColor};"></i> ${title || 'Notice'}`;
    }
    if (confirmModalMessage) confirmModalMessage.textContent = message || '';
    if (btnActionConfirm) {
      btnActionConfirm.textContent = 'OK';
      btnActionConfirm.style.backgroundColor = 'var(--accent-green)';
    }
    if (btnCancelConfirm) {
      btnCancelConfirm.style.display = 'none';
    }
    confirmCallback = () => {
      if (btnCancelConfirm) btnCancelConfirm.style.display = '';
      if (onConfirm) onConfirm();
    };
    showModal(confirmModal);
  }

  function showConfirmDialog({ title, message, confirmText, danger = false, onConfirm }) {
    if (btnCancelConfirm) btnCancelConfirm.style.display = '';
    if (confirmModalTitle) confirmModalTitle.innerHTML = `<i class="fa-solid fa-triangle-exclamation" style="color: ${danger ? '#ea4335' : 'var(--accent-green)'};"></i> ${title || 'Confirm Action'}`;
    if (confirmModalMessage) confirmModalMessage.textContent = message || 'Are you sure you want to proceed?';
    if (btnActionConfirm) {
      btnActionConfirm.textContent = confirmText || 'Confirm';
      btnActionConfirm.style.backgroundColor = danger ? '#ea4335' : 'var(--accent-green)';
    }
    confirmCallback = onConfirm;
    showModal(confirmModal);
  }

  if (btnCloseConfirmModal) btnCloseConfirmModal.addEventListener('click', () => hideModal(confirmModal));
  if (btnCancelConfirm) btnCancelConfirm.addEventListener('click', () => hideModal(confirmModal));
  if (btnActionConfirm) {
    btnActionConfirm.addEventListener('click', () => {
      hideModal(confirmModal);
      if (confirmCallback) confirmCallback();
    });
  }

  // -------------------------------------------------------------
  // Device Sync & QR Pairing UI Controllers
  // -------------------------------------------------------------
  const syncModal = document.getElementById('sync-modal');
  const btnSyncHeader = document.getElementById('btn-sync-header');
  const btnCloseSyncModal = document.getElementById('btn-close-sync-modal');
  const btnCloseSyncModalFooter = document.getElementById('btn-close-sync-modal-footer');
  const btnOpenSyncFromSettings = document.getElementById('btn-open-sync-from-settings');
  const modalBtnOpenSync = document.getElementById('modal-btn-open-sync');

  const tabBtnSyncAction = document.getElementById('tab-btn-sync-action');
  const tabBtnSyncQr = document.getElementById('tab-btn-sync-qr');
  const tabBtnSyncScan = document.getElementById('tab-btn-sync-scan');

  const tabContentSyncAction = document.getElementById('tab-content-sync-action');
  const tabContentSyncQr = document.getElementById('tab-content-sync-qr');
  const tabContentSyncScan = document.getElementById('tab-content-sync-scan');

  const btnSyncPush = document.getElementById('btn-sync-push');
  const btnSyncPull = document.getElementById('btn-sync-pull');
  const btnSyncSmart = document.getElementById('btn-sync-smart');

  const qrCodeContainer = document.getElementById('qr-code-container');
  const syncLinkInput = document.getElementById('sync-link-input');
  const btnCopySyncLink = document.getElementById('btn-copy-sync-link');
  const btnRegenerateSyncKey = document.getElementById('btn-regenerate-sync-key');

  const btnStartQrScanner = document.getElementById('btn-start-qr-scanner');
  const btnStopQrScanner = document.getElementById('btn-stop-qr-scanner');
  const qrReaderContainer = document.getElementById('qr-reader-container');
  const manualSyncTokenInput = document.getElementById('manual-sync-token-input');
  const btnApplyManualToken = document.getElementById('btn-apply-manual-token');

  let html5QrScannerInstance = null;

  function switchSyncTab(activeTab) {
    [tabBtnSyncAction, tabBtnSyncQr, tabBtnSyncScan].forEach(btn => {
      btn?.classList.remove('active');
    });
    [tabContentSyncAction, tabContentSyncQr, tabContentSyncScan].forEach(content => {
      content?.classList.add('hidden');
    });

    if (activeTab === 'action') {
      tabBtnSyncAction?.classList.add('active');
      tabContentSyncAction?.classList.remove('hidden');
    } else if (activeTab === 'qr') {
      tabBtnSyncQr?.classList.add('active');
      tabContentSyncQr?.classList.remove('hidden');
      renderQrCodeTab();
    } else if (activeTab === 'scan') {
      tabBtnSyncScan?.classList.add('active');
      tabContentSyncScan?.classList.remove('hidden');
    }
  }

  if (tabBtnSyncAction) tabBtnSyncAction.addEventListener('click', () => switchSyncTab('action'));
  if (tabBtnSyncQr) tabBtnSyncQr.addEventListener('click', () => switchSyncTab('qr'));
  if (tabBtnSyncScan) tabBtnSyncScan.addEventListener('click', () => switchSyncTab('scan'));

  function updateSyncStatusUI() {
    const { gistId, syncKey, githubToken, lastPushedAt, lastPulledAt } = SyncEngine.getSyncSettings();
    const vaultInfoEl = document.getElementById('sync-vault-info');
    const lastActivityEl = document.getElementById('sync-last-activity');
    const badgeEl = document.getElementById('sync-active-badge');

    if (gistId && syncKey) {
      if (vaultInfoEl) vaultInfoEl.innerHTML = `<i class="fa-solid fa-lock" style="color: var(--accent-green);"></i> Gist Vault ID: <code style="font-family: monospace;">${gistId.substring(0, 14)}...</code>`;
      if (badgeEl) {
        if (hasGistUpdateAvailable) {
          badgeEl.textContent = 'Gist Update Available!';
          badgeEl.style.backgroundColor = '#eab308';
          badgeEl.style.color = '#000000';
        } else {
          badgeEl.textContent = 'Gist Vault Active';
          badgeEl.style.backgroundColor = '#00a884';
          badgeEl.style.color = '#ffffff';
        }
      }
    } else if (githubToken) {
      if (vaultInfoEl) vaultInfoEl.textContent = 'Gist Vault: Ready (Will auto-create Gist on first push)';
      if (badgeEl) {
        badgeEl.textContent = 'PAT Token Set';
        badgeEl.style.backgroundColor = '#53bdeb';
      }
    } else {
      if (vaultInfoEl) vaultInfoEl.textContent = 'Gist Vault: PAT Token Required (Enter PAT below)';
      if (badgeEl) {
        badgeEl.textContent = 'Token Required';
        badgeEl.style.backgroundColor = '#ea4335';
      }
    }

    let activityStr = 'Last Sync: Never';
    if (lastPushedAt && lastPulledAt) {
      activityStr = `Last Push: ${lastPushedAt} | Last Pull: ${lastPulledAt}`;
    } else if (lastPushedAt) {
      activityStr = `Last Push: ${lastPushedAt}`;
    } else if (lastPulledAt) {
      activityStr = `Last Pull: ${lastPulledAt}`;
    }
    if (lastActivityEl) lastActivityEl.textContent = activityStr;
  }

  async function renderQrCodeTab() {
    let { gistId, syncKey, githubToken } = SyncEngine.getSyncSettings();
    if (!githubToken) {
      if (qrCodeContainer) qrCodeContainer.innerHTML = `<div style="padding: 20px; text-align: center; color: #ea4335; font-size: 12.5px;"><i class="fa-solid fa-triangle-exclamation" style="font-size: 26px; margin-bottom: 8px;"></i><br>GitHub PAT token required to generate sync QR code. Enter a token in TAB 1.</div>`;
      return;
    }
    if (!gistId || !syncKey) {
      try {
        const newSess = await SyncEngine.generateNewSession(githubToken);
        gistId = newSess.gistId;
        syncKey = newSess.syncKey;
      } catch (err) {
        if (qrCodeContainer) qrCodeContainer.innerHTML = `<div style="padding: 16px; text-align: center; color: #ea4335; font-size: 12px;">${err.message}</div>`;
        return;
      }
    }

    const syncUrl = SyncEngine.getSyncUrl(gistId, syncKey, githubToken);
    if (syncLinkInput) syncLinkInput.value = syncUrl;

    if (qrCodeContainer) {
      qrCodeContainer.innerHTML = '';
      if (typeof QRCode !== 'undefined') {
        try {
          new QRCode(qrCodeContainer, {
            text: syncUrl,
            width: 180,
            height: 180,
            colorDark: "#000000",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.M
          });
        } catch (e) {
          qrCodeContainer.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(syncUrl)}" alt="QR Code">`;
        }
      } else {
        qrCodeContainer.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(syncUrl)}" alt="QR Code">`;
      }
    }
    updateSyncStatusUI();
  }

  const syncGithubTokenInput = document.getElementById('sync-github-token-input');
  const syncGistIdInput = document.getElementById('sync-gist-id-input');
  const btnSaveGistSettings = document.getElementById('btn-save-gist-settings');

  function openSyncModal() {
    const { githubToken, gistId } = SyncEngine.getSyncSettings();
    if (syncGithubTokenInput) syncGithubTokenInput.value = githubToken || '';
    if (syncGistIdInput) syncGistIdInput.value = gistId || '';

    updateSyncStatusUI();
    showModal(syncModal);
  }

  if (btnSaveGistSettings) {
    btnSaveGistSettings.addEventListener('click', () => {
      const token = syncGithubTokenInput?.value.trim() || '';
      const gistId = syncGistIdInput?.value.trim() || '';
      SyncEngine.saveSyncSettings({ syncGithubToken: token, syncGistId: gistId });
      showToast('GitHub credentials saved!');
      updateSyncStatusUI();
    });
  }

  if (btnSyncHeader) btnSyncHeader.addEventListener('click', openSyncModal);
  if (btnCloseSyncModal) btnCloseSyncModal.addEventListener('click', () => { stopCameraScanner(); hideModal(syncModal); });
  if (btnCloseSyncModalFooter) btnCloseSyncModalFooter.addEventListener('click', () => { stopCameraScanner(); hideModal(syncModal); });
  if (btnOpenSyncFromSettings) btnOpenSyncFromSettings.addEventListener('click', () => { hideModal(settingsModal); openSyncModal(); });
  if (modalBtnOpenSync) modalBtnOpenSync.addEventListener('click', () => { hideModal(importModal); openSyncModal(); });

  // PUSH Action
  if (btnSyncPush) {
    btnSyncPush.addEventListener('click', async () => {
      btnSyncPush.disabled = true;
      btnSyncPush.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Encrypting & Uploading...`;
      updateSyncProgress('Preparing push...', 5);
      try {
        const res = await SyncEngine.pushToCloud((label, pct) => updateSyncProgress(label, pct));
        hasGistUpdateAvailable = false;
        const banner = document.getElementById('gist-update-floating-banner');
        if (banner) banner.remove();
        showToast('All chats, API keys, models & settings pushed to Gist Vault!');
        updateSyncStatusUI();
        hideSyncProgress(2000);
      } catch (err) {
        showToast(err.message, 'error');
        hideSyncProgress(500);
      } finally {
        btnSyncPush.disabled = false;
        btnSyncPush.innerHTML = `<i class="fa-solid fa-cloud-arrow-up"></i> 📤 Push Data to Gist Vault`;
      }
    });
  }

  // PULL Action
  if (btnSyncPull) {
    btnSyncPull.addEventListener('click', async () => {
      btnSyncPull.disabled = true;
      btnSyncPull.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Downloading & Decrypting...`;
      updateSyncProgress('Preparing pull...', 5);
      try {
        const res = await SyncEngine.pullFromCloud((label, pct) => updateSyncProgress(label, pct));
        hasGistUpdateAvailable = false;
        const banner = document.getElementById('gist-update-floating-banner');
        if (banner) banner.remove();
        await loadPersonas();
        loadSettingsIntoUI();
        if (personas && personas.length > 0) {
          const targetId = activePersonaId && personas.some(p => p.id === activePersonaId) ? activePersonaId : personas[0].id;
          selectPersona(targetId, true);
        }
        showToast(`Successfully pulled and restored ${res.count} persona(s) & settings from Gist!`);
        updateSyncStatusUI();
        hideSyncProgress(2000);
      } catch (err) {
        showToast(err.message, 'error');
        hideSyncProgress(500);
      } finally {
        btnSyncPull.disabled = false;
        btnSyncPull.innerHTML = `<i class="fa-solid fa-cloud-arrow-down"></i> 📥 Pull Data from Gist Vault`;
      }
    });
  }

  // SMART SYNC Action
  if (btnSyncSmart) {
    btnSyncSmart.addEventListener('click', async () => {
      btnSyncSmart.disabled = true;
      btnSyncSmart.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Merging Local & Gist...`;
      updateSyncProgress('Preparing smart sync...', 5);
      try {
        const res = await SyncEngine.smartSync((label, pct) => updateSyncProgress(label, pct));
        hasGistUpdateAvailable = false;
        const banner = document.getElementById('gist-update-floating-banner');
        if (banner) banner.remove();
        await loadPersonas();
        loadSettingsIntoUI();
        if (personas && personas.length > 0) {
          const targetId = activePersonaId && personas.some(p => p.id === activePersonaId) ? activePersonaId : personas[0].id;
          selectPersona(targetId, true);
        }
        showToast('Smart sync complete! Local & Gist vault merged and updated.');
        updateSyncStatusUI();
        hideSyncProgress(2000);
      } catch (err) {
        showToast(err.message, 'error');
        hideSyncProgress(500);
      } finally {
        btnSyncSmart.disabled = false;
        btnSyncSmart.innerHTML = `<i class="fa-solid fa-arrows-rotate"></i> 🔄 Smart Sync (Merge Local & Gist)`;
      }
    });
  }

  let hasGistUpdateAvailable = false;

  // CHECK GIST UPDATE (Method 1: If-None-Match ETag check)
  const btnCheckGistUpdate = document.getElementById('btn-check-gist-update');
  if (btnCheckGistUpdate) {
    btnCheckGistUpdate.addEventListener('click', async () => {
      btnCheckGistUpdate.disabled = true;
      btnCheckGistUpdate.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Checking (0 Bytes)...`;
      updateSyncProgress('Checking for Gist updates...', 10);
      try {
        const checkRes = await SyncEngine.checkGistUpdate((lbl, pct) => updateSyncProgress(lbl, pct));
        if (checkRes.hasUpdate) {
          hasGistUpdateAvailable = true;
          const timeStr = checkRes.updatedAt ? new Date(checkRes.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          showToast(`⚡ Gist update detected! (${timeStr}) Click "Pull Data" to restore.`, 'info');
          showGistUpdateBanner(checkRes.updatedAt);
        } else {
          hasGistUpdateAvailable = false;
          const banner = document.getElementById('gist-update-floating-banner');
          if (banner) banner.remove();
          showToast('✅ Gist is up to date! (0 bytes downloaded)');
        }
        updateSyncStatusUI();
        hideSyncProgress(2000);
      } catch (err) {
        showToast(err.message, 'error');
        hideSyncProgress(500);
      } finally {
        btnCheckGistUpdate.disabled = false;
        btnCheckGistUpdate.innerHTML = `<i class="fa-solid fa-cloud-sun"></i> ⚡ Check Gist Update (0 Bytes)`;
      }
    });
  }
  if (btnCopySyncLink) {
    btnCopySyncLink.addEventListener('click', () => {
      if (syncLinkInput && syncLinkInput.value) {
        navigator.clipboard.writeText(syncLinkInput.value);
        showToast('Sync link copied to clipboard!');
      }
    });
  }

  // Regenerate Token
  if (btnRegenerateSyncKey) {
    btnRegenerateSyncKey.addEventListener('click', async () => {
      showConfirmDialog({
        title: 'Generate New Pairing Token',
        message: 'This will reset your sync encryption key and generate a new session. Previously paired devices will need to scan the new QR code to stay in sync. Proceed?',
        confirmText: 'Generate New Key',
        danger: false,
        onConfirm: async () => {
          await SyncEngine.generateNewSession();
          await renderQrCodeTab();
          showToast('New sync session generated!');
        }
      });
    });
  }

  // Camera QR Scanner
  function stopCameraScanner() {
    if (html5QrScannerInstance) {
      try {
        html5QrScannerInstance.stop().then(() => {
          html5QrScannerInstance.clear();
          html5QrScannerInstance = null;
        }).catch(() => {});
      } catch (e) {}
    }
    if (qrReaderContainer) qrReaderContainer.style.display = 'none';
  }

  if (btnStartQrScanner) {
    btnStartQrScanner.addEventListener('click', () => {
      if (typeof Html5Qrcode === 'undefined') {
        showToast('QR Scanner library not loaded. Please paste sync token manually.', 'error');
        return;
      }
      if (qrReaderContainer) qrReaderContainer.style.display = 'block';

      try {
        html5QrScannerInstance = new Html5Qrcode("qr-reader");
        html5QrScannerInstance.start(
          { facingMode: "environment" },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          (decodedText) => {
            const parsed = SyncEngine.parseSyncUrl(decodedText);
            if (parsed) {
              SyncEngine.saveSyncSettings(parsed);
              stopCameraScanner();
              updateSyncStatusUI();
              switchSyncTab('action');
              showToast('Device paired successfully! Click "Pull Data" to restore your chats & settings.');
            } else {
              showToast('Unrecognized QR code token format.', 'error');
            }
          },
          () => {}
        ).catch(err => {
          showToast('Camera access error or permission denied.', 'error');
          if (qrReaderContainer) qrReaderContainer.style.display = 'none';
        });
      } catch (err) {
        showToast('Failed to start camera scanner.', 'error');
      }
    });
  }

  if (btnStopQrScanner) btnStopQrScanner.addEventListener('click', stopCameraScanner);

  // Manual Token Pairing
  if (btnApplyManualToken) {
    btnApplyManualToken.addEventListener('click', () => {
      const val = manualSyncTokenInput?.value || '';
      const parsed = SyncEngine.parseSyncUrl(val);
      if (parsed) {
        SyncEngine.saveSyncSettings(parsed);
        if (manualSyncTokenInput) manualSyncTokenInput.value = '';
        updateSyncStatusUI();
        switchSyncTab('action');
        showToast('Device paired successfully! Click "Pull Data" to restore your chats & settings.');
      } else {
        showToast('Invalid sync link or token. Please check and try again.', 'error');
      }
    });
  }

  // Automatic Link Pairing on Load if URL contains #sync?id=...&key=...
  if (window.location.hash && window.location.hash.includes('#sync?')) {
    const parsed = SyncEngine.parseSyncUrl(window.location.href);
    if (parsed) {
      SyncEngine.saveSyncSettings(parsed);
      history.replaceState(null, '', window.location.pathname);
      setTimeout(() => {
        openSyncModal();
        showToast('Device paired via sync link! Click "Pull Data" to sync everything.');
      }, 500);
    }
  }

  // Image Cropper Modal Elements
  const avatarCropModal = document.getElementById('avatar-crop-modal');
  const cropImage = document.getElementById('crop-image');
  const cropViewport = document.getElementById('crop-viewport');
  const cropZoomSlider = document.getElementById('crop-zoom-slider');
  const btnCloseCropModal = document.getElementById('btn-close-crop-modal');
  const btnCancelCrop = document.getElementById('btn-cancel-crop');
  const btnResetCrop = document.getElementById('btn-reset-crop');
  const btnApplyCrop = document.getElementById('btn-apply-crop');

  let cropState = { baseWidth: 260, baseHeight: 260, zoom: 1, offsetX: 0, offsetY: 0, isDragging: false, startX: 0, startY: 0 };

  function openCropModal(imageSrc) {
    cropImage.src = imageSrc;
    cropImage.onload = () => {
      const vpSize = 260;
      const nw = cropImage.naturalWidth || 300;
      const nh = cropImage.naturalHeight || 300;

      const coverScale = Math.max(vpSize / nw, vpSize / nh);
      cropState = {
        baseWidth: nw * coverScale,
        baseHeight: nh * coverScale,
        zoom: 1,
        offsetX: 0,
        offsetY: 0,
        isDragging: false,
        startX: 0,
        startY: 0
      };

      if (cropZoomSlider) {
        cropZoomSlider.min = "0.5";
        cropZoomSlider.max = "3";
        cropZoomSlider.step = "0.01";
        cropZoomSlider.value = "1";
      }

      applyCropTransform();
      showModal(avatarCropModal);
    };
  }

  function applyCropTransform() {
    const w = cropState.baseWidth * cropState.zoom;
    const h = cropState.baseHeight * cropState.zoom;

    cropImage.style.width = `${w}px`;
    cropImage.style.height = `${h}px`;
    cropImage.style.left = `calc(50% - ${w / 2}px + ${cropState.offsetX}px)`;
    cropImage.style.top = `calc(50% - ${h / 2}px + ${cropState.offsetY}px)`;
  }

  if (cropZoomSlider) {
    cropZoomSlider.addEventListener('input', (e) => {
      cropState.zoom = parseFloat(e.target.value);
      applyCropTransform();
    });
  }

  if (cropViewport) {
    cropViewport.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      cropState.zoom = Math.min(Math.max(0.5, cropState.zoom + delta), 3);
      if (cropZoomSlider) cropZoomSlider.value = cropState.zoom;
      applyCropTransform();
    }, { passive: false });

    cropViewport.addEventListener('mousedown', (e) => {
      cropState.isDragging = true;
      cropState.startX = e.clientX - cropState.offsetX;
      cropState.startY = e.clientY - cropState.offsetY;
      cropViewport.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
      if (!cropState.isDragging) return;
      cropState.offsetX = e.clientX - cropState.startX;
      cropState.offsetY = e.clientY - cropState.startY;
      applyCropTransform();
    });

    window.addEventListener('mouseup', () => {
      if (cropState.isDragging) {
        cropState.isDragging = false;
        cropViewport.style.cursor = 'grab';
      }
    });
  }

  if (btnResetCrop) {
    btnResetCrop.addEventListener('click', () => {
      cropState.zoom = 1;
      cropState.offsetX = 0;
      cropState.offsetY = 0;
      if (cropZoomSlider) cropZoomSlider.value = 1;
      applyCropTransform();
    });
  }

  if (btnCancelCrop) btnCancelCrop.addEventListener('click', () => hideModal(avatarCropModal));
  if (btnCloseCropModal) btnCloseCropModal.addEventListener('click', () => hideModal(avatarCropModal));

  if (btnApplyCrop) {
    btnApplyCrop.addEventListener('click', () => {
      const canvas = document.createElement('canvas');
      canvas.width = 300;
      canvas.height = 300;
      const ctx = canvas.getContext('2d');

      const vpRect = cropViewport.getBoundingClientRect();
      const imgRect = cropImage.getBoundingClientRect();

      const scaleX = cropImage.naturalWidth / imgRect.width;
      const scaleY = cropImage.naturalHeight / imgRect.height;

      const cropX = Math.max(0, (vpRect.left - imgRect.left) * scaleX);
      const cropY = Math.max(0, (vpRect.top - imgRect.top) * scaleY);
      const cropW = Math.min(cropImage.naturalWidth - cropX, vpRect.width * scaleX);
      const cropH = Math.min(cropImage.naturalHeight - cropY, vpRect.height * scaleY);

      ctx.drawImage(cropImage, cropX, cropY, cropW, cropH, 0, 0, 300, 300);

      const croppedDataUrl = canvas.toDataURL('image/jpeg', 0.9);
      formAvatarPreview.src = croppedDataUrl;
      hideModal(avatarCropModal);
    });
  }

  function showModal(modalEl) { modalEl.classList.remove('hidden'); }
  function hideModal(modalEl) { modalEl.classList.add('hidden'); }

  // -------------------------------------------------------------
  // App Load & Settings Integration
  // -------------------------------------------------------------
  async function loadPersonas() {
    personas = LocalDB.getPersonas();
    const groups = LocalDB.getGroups();
    renderContactList(personas, groups);
    if (!activePersonaId && !activeGroupId) {
      const latest = [
        ...personas.map(persona => ({ type: 'persona', id: persona.id, timestamp: persona.lastTimestamp || 0 })),
        ...groups.map(group => ({ type: 'group', id: group.id, timestamp: group.lastTimestamp || 0 }))
      ].sort((left, right) => right.timestamp - left.timestamp)[0];
      if (latest?.type === 'group') selectGroup(latest.id);
      else if (latest) selectPersona(latest.id);
    }
  }

  const PROVIDER_PRESET_MODELS = {
    openrouter: [
      { value: 'sao10k/l3.3-euryale-70b', label: 'OpenRouter: sao10k/l3.3-euryale-70b (Unrestricted RP)' },
      { value: DEFAULT_OPENROUTER_MODEL, label: 'OpenRouter: Nemotron 3 Ultra (free)' },
      { value: ERNIE_FREE_MODEL, label: 'OpenRouter: ERNIE 5.5 Flash Preview (free)' },
      { value: 'meta-llama/llama-3.3-70b-instruct', label: 'OpenRouter: meta-llama/llama-3.3-70b-instruct (Fast 70B)' },
      { value: 'gryphe/mythomax-l2-13b', label: 'OpenRouter: gryphe/mythomax-l2-13b (Classic RP)' }
    ],
    deepinfra: [
      { value: 'NousResearch/Hermes-3-Llama-3.1-70B', label: 'DeepInfra: NousResearch/Hermes-3-Llama-3.1-70B' },
      { value: 'meta-llama/Llama-3.3-70B-Instruct', label: 'DeepInfra: meta-llama/Llama-3.3-70B-Instruct' }
    ],
    webbridge: [
      { value: 'deepseek-chat', label: 'DeepSeek Web: Use model selected in DeepSeek' },
      { value: 'gemini-advanced', label: 'Gemini Web: Advanced' }
    ],
    lmstudio: [
      { value: DEFAULT_LMSTUDIO_MODEL, label: 'LM Studio: Loaded / Default Model' }
    ]
  };

  const BUILTIN_PRESET_VALUES = new Set([
    'sao10k/l3.3-euryale-70b',
    DEFAULT_OPENROUTER_MODEL,
    ERNIE_FREE_MODEL,
    'meta-llama/llama-3.3-70b-instruct',
    'gryphe/mythomax-l2-13b',
    'NousResearch/Hermes-3-Llama-3.1-70B',
    'meta-llama/Llama-3.3-70B-Instruct',
    'deepseek-chat',
    'deepseek-reasoner',
    'deepseek-expert',
    'gemini-advanced',
    DEFAULT_LMSTUDIO_MODEL
  ]);

  const OPENROUTER_ONLY_PRESETS = new Set([
    'sao10k/l3.3-euryale-70b',
    DEFAULT_OPENROUTER_MODEL,
    ERNIE_FREE_MODEL,
    'meta-llama/llama-3.3-70b-instruct',
    'gryphe/mythomax-l2-13b'
  ]);

  const DEEPINFRA_ONLY_PRESETS = new Set([
    'NousResearch/Hermes-3-Llama-3.1-70B',
    'meta-llama/Llama-3.3-70B-Instruct'
  ]);

  const WEB_BRIDGE_ONLY_PRESETS = new Set([
    'deepseek-chat',
    'deepseek-reasoner',
    'deepseek-expert',
    'gemini-advanced'
  ]);

  const LMSTUDIO_ONLY_PRESETS = new Set([
    DEFAULT_LMSTUDIO_MODEL
  ]);

  let settingsProviderModels = {
    openrouter: DEFAULT_OPENROUTER_MODEL,
    deepinfra: 'NousResearch/Hermes-3-Llama-3.1-70B',
    webbridge: 'deepseek-chat',
    lmstudio: DEFAULT_LMSTUDIO_MODEL
  };

  let settingsMemProviderModels = {
    openrouter: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    deepinfra: 'NousResearch/Hermes-3-Llama-3.1-70B',
    lmstudio: DEFAULT_LMSTUDIO_MODEL
  };

  function getActiveChatProvider() {
    if (document.getElementById('card-lmstudio')?.classList.contains('active')) return 'lmstudio';
    if (document.getElementById('card-webbridge')?.classList.contains('active')) return 'webbridge';
    if (document.getElementById('card-deepinfra')?.classList.contains('active')) return 'deepinfra';
    return 'openrouter';
  }

  function getDefaultProviderModel(provider) {
    if (provider === 'lmstudio') return DEFAULT_LMSTUDIO_MODEL;
    if (provider === 'webbridge') return 'deepseek-chat';
    if (provider === 'deepinfra') return 'NousResearch/Hermes-3-Llama-3.1-70B';
    return DEFAULT_OPENROUTER_MODEL;
  }

  function isUnavailablePreset(provider, model) {
    if (provider === 'lmstudio') {
      return OPENROUTER_ONLY_PRESETS.has(model)
        || DEEPINFRA_ONLY_PRESETS.has(model)
        || WEB_BRIDGE_ONLY_PRESETS.has(model);
    }
    if (provider === 'webbridge') {
      return OPENROUTER_ONLY_PRESETS.has(model)
        || DEEPINFRA_ONLY_PRESETS.has(model)
        || LMSTUDIO_ONLY_PRESETS.has(model)
        || model === 'deepseek-reasoner'
        || model === 'deepseek-expert';
    }
    if (provider === 'deepinfra') {
      return OPENROUTER_ONLY_PRESETS.has(model)
        || WEB_BRIDGE_ONLY_PRESETS.has(model)
        || LMSTUDIO_ONLY_PRESETS.has(model);
    }
    return DEEPINFRA_ONLY_PRESETS.has(model)
      || WEB_BRIDGE_ONLY_PRESETS.has(model)
      || LMSTUDIO_ONLY_PRESETS.has(model);
  }

  function getSavedCustomModels() {
    const settings = LocalDB.getSettings();
    const list = Array.isArray(settings.customModels) ? settings.customModels : [];
    return list.filter(m => m && !BUILTIN_PRESET_VALUES.has(m));
  }

  function getRemovedPresetModels() {
    const settings = LocalDB.getSettings();
    return new Set(Array.isArray(settings.removedPresetModels) ? settings.removedPresetModels : []);
  }

  function isPresetRemoved(model) {
    return getRemovedPresetModels().has(model);
  }

  function getAvailablePresetModels(provider) {
    const removed = getRemovedPresetModels();
    return (PROVIDER_PRESET_MODELS[provider] || PROVIDER_PRESET_MODELS.openrouter)
      .filter(preset => !removed.has(preset.value));
  }

  function getFallbackModel(provider, preferred = '') {
    const available = getAvailablePresetModels(provider);
    if (preferred && !BUILTIN_PRESET_VALUES.has(preferred)) return preferred;
    if (preferred && available.some(preset => preset.value === preferred)) return preferred;
    const defaultModel = getDefaultProviderModel(provider);
    return available.find(preset => preset.value === defaultModel)?.value
      || (provider === 'openrouter' ? available.find(preset => preset.value.endsWith(':free'))?.value : '')
      || available[0]?.value || '';
  }

  function getActiveMemoryProvider() {
    if (document.getElementById('card-mem-lmstudio')?.classList.contains('active')) return 'lmstudio';
    if (document.getElementById('card-mem-deepinfra')?.classList.contains('active')) return 'deepinfra';
    if (document.getElementById('card-mem-openrouter')?.classList.contains('active')) return 'openrouter';
    return getActiveChatProvider();
  }

  function updateLmStudioSettingsVisibility() {
    const lmStudioSettingsGroup = document.getElementById('lmstudio-settings-group');
    const lmStudioMemNote = document.getElementById('lmstudio-memory-note');
    const memUsesLmStudio = document.getElementById('card-mem-lmstudio')?.classList.contains('active');
    const chatUsesLmStudio = getActiveChatProvider() === 'lmstudio';
    if (lmStudioSettingsGroup) {
      lmStudioSettingsGroup.style.display = (chatUsesLmStudio || memUsesLmStudio) ? 'flex' : 'none';
    }
    if (lmStudioMemNote) {
      lmStudioMemNote.style.display = memUsesLmStudio ? 'block' : 'none';
    }
  }

  function saveCustomModel(modelStr) {
    const val = (modelStr || '').trim();
    if (!val || val === 'custom' || BUILTIN_PRESET_VALUES.has(val)) return;

    let customModels = getSavedCustomModels();
    if (!customModels.includes(val)) {
      customModels.push(val);
      LocalDB.saveSettings({ customModels });
    }
    renderCustomModelsInSelects();
  }

  function removeCustomModel(modelStr) {
    const customModels = getSavedCustomModels().filter(m => m !== modelStr);
    LocalDB.saveSettings({ customModels });
    renderCustomModelsInSelects();
    showToast(`Removed custom model '${modelStr}'`);
  }

  function removePresetModel(modelStr, provider) {
    const available = getAvailablePresetModels(provider);
    if (available.length <= 1) {
      showToast('Keep at least one preset model available for this provider.', 'info');
      return;
    }
    const removed = [...getRemovedPresetModels(), modelStr];
    LocalDB.saveSettings({ removedPresetModels: [...new Set(removed)] });
    const fallback = getFallbackModel(provider);
    if (settingsProviderModels[provider] === modelStr) settingsProviderModels[provider] = fallback;
    renderCustomModelsInSelects();
    if (getActiveChatProvider() === provider) setModelUI(settingsProviderModels[provider]);
    if (getActiveMemoryProvider() === provider) setMemModelUI(settingsMemProviderModels[provider] || fallback);
    showToast(`Removed preset model '${modelStr}'`);
  }

  function restorePresetModels() {
    LocalDB.saveSettings({ removedPresetModels: [] });
    renderCustomModelsInSelects();
    showToast('Restored preset models');
  }

  function createModelLibraryTag({ model, label, provider, preset }) {
    const tag = document.createElement('span');
    tag.className = 'model-library-tag';
    const name = document.createElement('span');
    name.textContent = preset ? label : `Custom: ${model}`;
    name.title = model;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'model-library-remove';
    remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    remove.setAttribute('aria-label', `Remove ${preset ? 'preset' : 'custom'} model ${model}`);
    remove.title = `Remove ${preset ? 'preset' : 'custom'} model`;
    remove.addEventListener('click', () => {
      if (preset) removePresetModel(model, provider);
      else removeCustomModel(model);
    });
    tag.append(name, remove);
    return tag;
  }

  function renderCustomModelsInSelects() {
    const customModels = getSavedCustomModels();
    const activeProv = getActiveChatProvider();
    const activeMemProv = getActiveMemoryProvider();
    const selectConfigs = [
      { id: 'settings-model-preset', provider: activeProv },
      { id: 'settings-memory-model-preset', provider: activeMemProv }
    ];

    selectConfigs.forEach(({ id, provider }) => {
      const select = document.getElementById(id);
      if (!select) return;
      const currentVal = select.value;
      const presets = getAvailablePresetModels(provider);
      select.innerHTML = '';

      presets.forEach(preset => {
        const option = document.createElement('option');
        option.value = preset.value;
        option.textContent = preset.label;
        select.appendChild(option);
      });

      customModels.forEach(model => {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = `Custom: ${model}`;
        option.className = 'user-custom-model-option';
        select.appendChild(option);
      });

      const customOption = document.createElement('option');
      customOption.value = 'custom';
      customOption.textContent = '+ Custom Model Identifier...';
      select.appendChild(customOption);

      if (Array.from(select.options).some(option => option.value === currentVal)) {
        select.value = currentVal;
      } else if (presets[0]) {
        select.value = presets[0].value;
      } else {
        select.value = 'custom';
      }
    });

    renderSavedCustomModelsTags();
  }

  function renderSavedCustomModelsTags() {
    const customModels = getSavedCustomModels();
    const removed = getRemovedPresetModels();
    const configs = [
      {
        container: document.getElementById('saved-custom-models-container'),
        provider: getActiveChatProvider(),
        heading: 'Available chat models'
      },
      {
        container: document.getElementById('saved-mem-custom-models-container'),
        provider: getActiveMemoryProvider(),
        heading: 'Available memory models'
      }
    ];

    configs.forEach(({ container, provider, heading }) => {
      if (!container) return;
      container.innerHTML = '';
      const presets = PROVIDER_PRESET_MODELS[provider] || [];
      const availablePresets = presets.filter(preset => !removed.has(preset.value));
      const hasRemovedForProvider = presets.some(preset => removed.has(preset.value));
      if (!availablePresets.length && !customModels.length) return;

      const headingEl = document.createElement('div');
      headingEl.className = 'model-library-heading';
      headingEl.textContent = `${heading} (${provider})`;
      container.appendChild(headingEl);

      availablePresets.forEach(preset => {
        container.appendChild(createModelLibraryTag({
          model: preset.value,
          label: preset.label,
          provider,
          preset: true
        }));
      });
      customModels.forEach(model => {
        container.appendChild(createModelLibraryTag({
          model,
          label: model,
          provider,
          preset: false
        }));
      });

      if (hasRemovedForProvider) {
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'model-library-restore';
        restore.innerHTML = '<i class="fa-solid fa-rotate-left"></i> Restore presets';
        restore.addEventListener('click', restorePresetModels);
        container.appendChild(restore);
      }
    });
  }

  function setModelUI(modelVal) {
    const provider = getActiveChatProvider();
    const resolvedModel = getFallbackModel(provider, modelVal);
    renderCustomModelsInSelects();
    const modelPreset = document.getElementById('settings-model-preset');
    const modelCustom = document.getElementById('settings-model-custom');
    const customGroup = document.getElementById('custom-model-input-group');
    if (!modelPreset) return;

    const hasOpt = Array.from(modelPreset.options).some(option => option.value === resolvedModel);
    if (hasOpt) {
      modelPreset.value = resolvedModel;
      customGroup?.classList.add('hidden');
      if (modelCustom) modelCustom.value = '';
    } else {
      modelPreset.value = 'custom';
      customGroup?.classList.remove('hidden');
      if (modelCustom) modelCustom.value = resolvedModel || modelVal || '';
    }
  }

  function getModelFromUI() {
    const modelPreset = document.getElementById('settings-model-preset');
    const modelCustom = document.getElementById('settings-model-custom');
    const presetVal = modelPreset?.value;
    const customVal = modelCustom?.value.trim();
    return (presetVal === 'custom' && customVal) ? customVal : (presetVal !== 'custom' ? presetVal : customVal || '');
  }

  function setMemModelUI(modelVal) {
    const provider = getActiveMemoryProvider();
    const resolvedModel = getFallbackModel(provider, modelVal);
    renderCustomModelsInSelects();
    const memModelPreset = document.getElementById('settings-memory-model-preset');
    const memModelCustom = document.getElementById('settings-memory-model-custom');
    const memCustomGroup = document.getElementById('mem-custom-model-input-group');
    if (!memModelPreset) return;

    const hasOpt = Array.from(memModelPreset.options).some(option => option.value === resolvedModel);
    if (hasOpt) {
      memModelPreset.value = resolvedModel;
      memCustomGroup?.classList.add('hidden');
      if (memModelCustom) memModelCustom.value = '';
    } else {
      memModelPreset.value = 'custom';
      memCustomGroup?.classList.remove('hidden');
      if (memModelCustom) memModelCustom.value = resolvedModel || modelVal || '';
    }
  }

  function getMemModelFromUI() {
    const memModelPreset = document.getElementById('settings-memory-model-preset');
    const memModelCustom = document.getElementById('settings-memory-model-custom');
    const presetVal = memModelPreset?.value;
    const customVal = memModelCustom?.value.trim();
    return (presetVal === 'custom' && customVal) ? customVal : (presetVal !== 'custom' ? presetVal : customVal || '');
  }

  function loadSettingsIntoUI() {
    const settings = LocalDB.getSettings();

    const openrouterKeyInput = document.getElementById('settings-openrouter-key');
    const deepinfraKeyInput = document.getElementById('settings-deepinfra-key');
    const webBridgeKindInput = document.getElementById('settings-web-bridge-kind');
    const lmstudioUrlInput = document.getElementById('settings-lmstudio-url');
    const lmstudioKeyInput = document.getElementById('settings-lmstudio-key');
    if (openrouterKeyInput) openrouterKeyInput.value = settings.openrouterKey || '';
    if (deepinfraKeyInput) deepinfraKeyInput.value = settings.deepinfraKey || '';
    if (webBridgeKindInput) webBridgeKindInput.value = settings.webBridgeKind || 'deepseek';
    if (lmstudioUrlInput) lmstudioUrlInput.value = settings.lmstudioUrl || '';
    if (lmstudioKeyInput) lmstudioKeyInput.value = settings.lmstudioKey || '';

    const storedProvider = (settings.provider || 'openrouter').toLowerCase();
    const provider = PROVIDER_PRESET_MODELS[storedProvider] ? storedProvider : 'openrouter';
    ['openrouter', 'deepinfra', 'webbridge', 'lmstudio'].forEach(candidate => {
      const card = document.getElementById(`card-${candidate}`);
      const isActive = candidate === provider;
      card?.classList.toggle('active', isActive);
      const radio = card?.querySelector('input[type="radio"]');
      if (radio) radio.checked = isActive;
    });
    const webBridgeSettingsGroup = document.getElementById('web-bridge-settings-group');
    if (webBridgeSettingsGroup) webBridgeSettingsGroup.style.display = provider === 'webbridge' ? 'flex' : 'none';
    if (provider === 'webbridge') updateWebBridgeStatus();

    const savedModels = {
      openrouter: settings.lastOpenRouterModel,
      deepinfra: settings.lastDeepInfraModel,
      webbridge: settings.lastWebBridgeModel,
      lmstudio: settings.lastLmStudioModel
    };
    savedModels[provider] = settings.model || savedModels[provider];
    for (const [candidate, model] of Object.entries(savedModels)) {
      settingsProviderModels[candidate] = getFallbackModel(candidate, model);
    }
    setModelUI(settingsProviderModels[provider]);

    document.getElementById('settings-temp').value = settings.temperature !== undefined ? settings.temperature : 0.68;
    document.getElementById('temp-val-display').textContent = settings.temperature !== undefined ? settings.temperature : 0.68;

    document.getElementById('settings-freq-penalty').value = settings.frequencyPenalty !== undefined ? settings.frequencyPenalty : 0;
    document.getElementById('freq-penalty-display').textContent = settings.frequencyPenalty !== undefined ? settings.frequencyPenalty : 0;

    document.getElementById('settings-presence-penalty').value = settings.presencePenalty !== undefined ? settings.presencePenalty : 0;
    document.getElementById('presence-penalty-display').textContent = settings.presencePenalty !== undefined ? settings.presencePenalty : 0;

    document.getElementById('settings-rep-penalty').value = settings.repetitionPenalty !== undefined ? settings.repetitionPenalty : 1;
    document.getElementById('rep-penalty-display').textContent = settings.repetitionPenalty !== undefined ? settings.repetitionPenalty : 1;

    const contextBudgetValue = settings.contextBudget || 12000;
    const ctxSliderEl = document.getElementById('settings-context-budget');
    const ctxNumEl = document.getElementById('settings-context-budget-num');
    const ctxDisplayEl = document.getElementById('context-budget-display');
    if (ctxSliderEl) ctxSliderEl.value = contextBudgetValue;
    if (ctxNumEl) ctxNumEl.value = contextBudgetValue;
    if (ctxDisplayEl) ctxDisplayEl.textContent = contextBudgetValue;

    const maxHistoryEl = document.getElementById('settings-max-history');
    if (maxHistoryEl) {
      maxHistoryEl.value = settings.maxMessageHistory !== undefined ? settings.maxMessageHistory : 30;
      document.getElementById('max-history-display').textContent = settings.maxMessageHistory !== undefined ? settings.maxMessageHistory : 30;
    }

    const maxTokensEl = document.getElementById('settings-max-tokens');
    if (maxTokensEl) {
      maxTokensEl.value = settings.maxTokens || 1200;
      document.getElementById('max-tokens-display').textContent = settings.maxTokens || 1200;
    }

    const memBudget = settings.memoryBudget || 5000;
    const memBudgetInputEl = document.getElementById('settings-memory-budget');
    const memBudgetNumEl = document.getElementById('settings-memory-budget-num');
    const memBudgetDisplayEl = document.getElementById('memory-budget-display');
    if (memBudgetInputEl) memBudgetInputEl.value = memBudget;
    if (memBudgetNumEl) memBudgetNumEl.value = memBudget;
    if (memBudgetDisplayEl) memBudgetDisplayEl.textContent = memBudget;

    const memProv = settings.memoryProvider || 'inherit';
    const cardMemInherit = document.getElementById('card-mem-inherit');
    const cardMemOpenRouter = document.getElementById('card-mem-openrouter');
    const cardMemDeepInfra = document.getElementById('card-mem-deepinfra');
    const cardMemLmStudio = document.getElementById('card-mem-lmstudio');
    const groupMemoryModel = document.getElementById('group-memory-model');

    cardMemInherit?.classList.toggle('active', memProv === 'inherit');
    cardMemOpenRouter?.classList.toggle('active', memProv === 'openrouter');
    cardMemDeepInfra?.classList.toggle('active', memProv === 'deepinfra');
    cardMemLmStudio?.classList.toggle('active', memProv === 'lmstudio');

    if (groupMemoryModel) {
      groupMemoryModel.style.display = memProv === 'inherit' ? 'none' : 'block';
    }
    updateLmStudioSettingsVisibility();

    let memOpenrouterModel = settings.lastMemOpenRouterModel || (memProv === 'openrouter' ? settings.memoryModel : 'nvidia/nemotron-3-ultra-550b-a55b:free');
    if (isUnavailablePreset('openrouter', memOpenrouterModel)) memOpenrouterModel = 'nvidia/nemotron-3-ultra-550b-a55b:free';
    settingsMemProviderModels.openrouter = memOpenrouterModel;

    let memDeepinfraModel = settings.lastMemDeepInfraModel || (memProv === 'deepinfra' ? settings.memoryModel : 'NousResearch/Hermes-3-Llama-3.1-70B');
    if (isUnavailablePreset('deepinfra', memDeepinfraModel)) memDeepinfraModel = 'NousResearch/Hermes-3-Llama-3.1-70B';
    settingsMemProviderModels.deepinfra = memDeepinfraModel;

    let memLmstudioModel = settings.lastMemLmStudioModel || (memProv === 'lmstudio' ? settings.memoryModel : DEFAULT_LMSTUDIO_MODEL);
    if (isUnavailablePreset('lmstudio', memLmstudioModel)) memLmstudioModel = DEFAULT_LMSTUDIO_MODEL;
    settingsMemProviderModels.lmstudio = memLmstudioModel;

    if (memProv !== 'inherit') {
      const currentMemActiveModel = settingsMemProviderModels[memProv] || getDefaultProviderModel(memProv);
      setMemModelUI(currentMemActiveModel);
    }

    applyTheme(settings.theme || 'whatsapp-dark');
  }

  // Theme Manager & Color Palette Selector
  const THEME_BG_COLORS = {
    'whatsapp-dark': '#0b141a',
    'cyberpunk': '#0b0914',
    'nordic-frost': '#0f172a',
    'dracula': '#181825',
    'tokyo-night': '#16161e',
    'oled-black': '#000000',
    'sunset-rose': '#1c1317',
    'whatsapp-light': '#f0f2f5'
  };

  function applyTheme(themeId = 'whatsapp-dark') {
    const validTheme = THEME_BG_COLORS[themeId] ? themeId : 'whatsapp-dark';
    document.documentElement.setAttribute('data-theme', validTheme);

    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', THEME_BG_COLORS[validTheme]);
    }

    document.querySelectorAll('.theme-card').forEach(card => {
      const cardThemeId = card.getAttribute('data-theme-id');
      if (cardThemeId === validTheme) {
        card.classList.add('active');
        card.style.border = '2px solid var(--accent-green)';
      } else {
        card.classList.remove('active');
        card.style.border = '1px solid var(--border-color)';
      }
    });
  }

  document.querySelectorAll('.theme-card').forEach(card => {
    card.addEventListener('click', () => {
      const themeId = card.getAttribute('data-theme-id');
      applyTheme(themeId);
    });
  });

  // Provider Selection Event Listeners in Settings
  const cardOpenRouter = document.getElementById('card-openrouter');
  const cardDeepInfra = document.getElementById('card-deepinfra');
  const cardWebBridge = document.getElementById('card-webbridge');
  const cardLmStudio = document.getElementById('card-lmstudio');
  const webBridgeSettingsGroup = document.getElementById('web-bridge-settings-group');

  async function updateWebBridgeStatus() {
    const statusEl = document.getElementById('web-bridge-status');
    if (!statusEl) return;
    statusEl.textContent = 'Checking extension...';
    const available = await isWebBridgeExtensionAvailable();
    statusEl.textContent = available
      ? 'Extension detected. The selected web chat will open automatically when needed.'
      : 'Extension not detected. Install it once and reload this page.';
    statusEl.style.color = available ? 'var(--accent-green)' : '#ea4335';
  }

  function updateLmStudioMixedContentHint() {
    const statusEl = document.getElementById('lmstudio-status');
    const urlInput = document.getElementById('settings-lmstudio-url');
    if (!statusEl || !urlInput) return;
    const raw = urlInput.value.trim();
    if (!raw) {
      statusEl.textContent = 'Supports Tailscale IP (http://100.x.y.z:1234/v1), MagicDNS, or HTTPS via tailscale serve.';
      statusEl.style.color = 'var(--text-muted)';
      return;
    }
    try {
      const normalized = normalizeLmStudioBaseUrl(raw);
      if (window.location.protocol === 'https:' && normalized.startsWith('http://')) {
        statusEl.textContent = `Warning: HTTPS page cannot call HTTP (${normalized}) due to browser mixed-content rules. Use an HTTPS Tailscale URL (tailscale serve) or run over HTTP.`;
        statusEl.style.color = '#ea4335';
      } else {
        statusEl.textContent = `Endpoint: ${normalized}/chat/completions`;
        statusEl.style.color = 'var(--text-muted)';
      }
    } catch (err) {
      statusEl.textContent = err.message;
      statusEl.style.color = '#ea4335';
    }
  }

  async function fetchLmStudioModels() {
    const statusEl = document.getElementById('lmstudio-status');
    const urlInput = document.getElementById('settings-lmstudio-url');
    const keyInput = document.getElementById('settings-lmstudio-key');
    const btn = document.getElementById('btn-fetch-lmstudio-models');
    if (!statusEl || !urlInput) return;

    let baseUrl;
    try {
      baseUrl = normalizeLmStudioBaseUrl(urlInput.value);
    } catch (err) {
      statusEl.textContent = err.message;
      statusEl.style.color = '#ea4335';
      return;
    }
    if (!baseUrl) {
      statusEl.textContent = 'Enter your LM Studio / Tailscale URL first (e.g. http://100.x.y.z:1234/v1).';
      statusEl.style.color = '#ea4335';
      return;
    }

    urlInput.value = baseUrl;
    const apiKey = (keyInput?.value || '').trim();
    const headers = apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {};
    statusEl.textContent = `Connecting to ${baseUrl}/models...`;
    statusEl.style.color = 'var(--text-muted)';
    if (btn) btn.disabled = true;

    try {
      const response = await fetch(`${baseUrl}/models`, { headers });
      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`HTTP ${response.status}: ${ProviderErrors.describe(errText, response.statusText)}`);
      }
      const data = await response.json();
      const models = Array.isArray(data?.data) ? data.data.map(m => m?.id).filter(Boolean) : [];
      if (!models.length) {
        statusEl.textContent = 'Connected, but no models are currently loaded in LM Studio.';
        statusEl.style.color = 'var(--text-muted)';
        return;
      }
      models.forEach(saveCustomModel);
      if (getActiveChatProvider() === 'lmstudio') {
        const current = getModelFromUI();
        if (!current || current === DEFAULT_LMSTUDIO_MODEL) {
          settingsProviderModels.lmstudio = models[0];
          setModelUI(models[0]);
        }
      }
      if (document.getElementById('card-mem-lmstudio')?.classList.contains('active')) {
        const currentMem = getMemModelFromUI();
        if (!currentMem || currentMem === DEFAULT_LMSTUDIO_MODEL) {
          settingsMemProviderModels.lmstudio = models[0];
          setMemModelUI(models[0]);
        }
      }
      statusEl.textContent = `Connected. Found ${models.length} model${models.length === 1 ? '' : 's'} (added to model selector).`;
      statusEl.style.color = 'var(--accent-green)';
    } catch (err) {
      const isMixedContent = window.location.protocol === 'https:' && baseUrl.startsWith('http://');
      const hint = isMixedContent
        ? ' Browsers block HTTP requests from HTTPS pages; use tailscale serve for HTTPS.'
        : ' Check Tailscale connectivity, "Serve on Local Network", and "Enable CORS" in LM Studio.';
      statusEl.textContent = `Connection failed: ${err.message || err}.${hint}`;
      statusEl.style.color = '#ea4335';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function switchProvider(newProvider) {
    const currentProvider = getActiveChatProvider();
    if (currentProvider === newProvider) return;

    settingsProviderModels[currentProvider] = getModelFromUI();

    [
      ['openrouter', cardOpenRouter],
      ['deepinfra', cardDeepInfra],
      ['webbridge', cardWebBridge],
      ['lmstudio', cardLmStudio]
    ].forEach(([provider, card]) => {
      const isActive = provider === newProvider;
      card?.classList.toggle('active', isActive);
      const radio = card?.querySelector('input[type="radio"]');
      if (radio) radio.checked = isActive;
    });
    if (webBridgeSettingsGroup) {
      webBridgeSettingsGroup.style.display = newProvider === 'webbridge' ? 'flex' : 'none';
    }
    if (newProvider === 'webbridge') updateWebBridgeStatus();
    updateLmStudioSettingsVisibility();
    if (newProvider === 'lmstudio') updateLmStudioMixedContentHint();

    let nextModel = settingsProviderModels[newProvider];
    if (!nextModel || isUnavailablePreset(newProvider, nextModel)) {
      nextModel = getDefaultProviderModel(newProvider);
    }
    nextModel = getFallbackModel(newProvider, nextModel);
    settingsProviderModels[newProvider] = nextModel;
    setModelUI(nextModel);
  }

  cardOpenRouter?.addEventListener('click', () => switchProvider('openrouter'));
  cardDeepInfra?.addEventListener('click', () => switchProvider('deepinfra'));
  cardWebBridge?.addEventListener('click', () => switchProvider('webbridge'));
  cardLmStudio?.addEventListener('click', () => switchProvider('lmstudio'));
  document.getElementById('settings-lmstudio-url')?.addEventListener('input', updateLmStudioMixedContentHint);
  document.getElementById('btn-fetch-lmstudio-models')?.addEventListener('click', fetchLmStudioModels);

  const webBridgeKindInput = document.getElementById('settings-web-bridge-kind');
  webBridgeKindInput?.addEventListener('change', () => {
    const defaultModels = {
      deepseek: 'deepseek-chat',
      gemini: 'gemini-advanced'
    };
    const model = defaultModels[webBridgeKindInput.value];
    if (!model) return;
    settingsProviderModels.webbridge = model;
    if (getActiveChatProvider() === 'webbridge') setModelUI(model);
  });

  document.getElementById('btn-open-web-login')?.addEventListener('click', () => {
    window.postMessage({
      source: 'persona-chat-app',
      type: 'open-login',
      provider: webBridgeKindInput?.value || 'deepseek'
    }, window.location.origin);
    setTimeout(updateWebBridgeStatus, 500);
  });

  // Memory Route Selection Event Listeners
  const cardMemInherit = document.getElementById('card-mem-inherit');
  const cardMemOpenRouter = document.getElementById('card-mem-openrouter');
  const cardMemDeepInfra = document.getElementById('card-mem-deepinfra');
  const cardMemLmStudio = document.getElementById('card-mem-lmstudio');
  const groupMemoryModel = document.getElementById('group-memory-model');

  function getSelectedMemRoute() {
    if (cardMemLmStudio?.classList.contains('active')) return 'lmstudio';
    if (cardMemDeepInfra?.classList.contains('active')) return 'deepinfra';
    if (cardMemOpenRouter?.classList.contains('active')) return 'openrouter';
    return 'inherit';
  }

  function switchMemProvider(newMemProv) {
    const currentMemProv = getSelectedMemRoute();

    if (currentMemProv !== 'inherit') {
      settingsMemProviderModels[currentMemProv] = getMemModelFromUI();
    }

    cardMemInherit?.classList.toggle('active', newMemProv === 'inherit');
    cardMemOpenRouter?.classList.toggle('active', newMemProv === 'openrouter');
    cardMemDeepInfra?.classList.toggle('active', newMemProv === 'deepinfra');
    cardMemLmStudio?.classList.toggle('active', newMemProv === 'lmstudio');

    if (groupMemoryModel) {
      groupMemoryModel.style.display = newMemProv === 'inherit' ? 'none' : 'block';
    }
    updateLmStudioSettingsVisibility();
    if (newMemProv === 'lmstudio') updateLmStudioMixedContentHint();

    if (newMemProv !== 'inherit') {
      let nextMemModel = settingsMemProviderModels[newMemProv];
      if (!nextMemModel || isUnavailablePreset(newMemProv, nextMemModel)) {
        nextMemModel = getDefaultProviderModel(newMemProv);
      }
      settingsMemProviderModels[newMemProv] = nextMemModel;
      setMemModelUI(nextMemModel);
    }
  }

  if (cardMemInherit) cardMemInherit.addEventListener('click', () => switchMemProvider('inherit'));
  if (cardMemOpenRouter) cardMemOpenRouter.addEventListener('click', () => switchMemProvider('openrouter'));
  if (cardMemDeepInfra) cardMemDeepInfra.addEventListener('click', () => switchMemProvider('deepinfra'));
  if (cardMemLmStudio) cardMemLmStudio.addEventListener('click', () => switchMemProvider('lmstudio'));

  const modelPresetEl = document.getElementById('settings-model-preset');
  const modelCustomEl = document.getElementById('settings-model-custom');
  const btnAddCustomModel = document.getElementById('btn-add-custom-model');

  function updateCurrentProviderModelTracking() {
    settingsProviderModels[getActiveChatProvider()] = getModelFromUI();
  }

  if (modelPresetEl) {
    modelPresetEl.addEventListener('change', (e) => {
      const customGroup = document.getElementById('custom-model-input-group');
      if (e.target.value === 'custom') {
        customGroup?.classList.remove('hidden');
      } else {
        customGroup?.classList.add('hidden');
      }
      updateCurrentProviderModelTracking();
    });
  }

  if (modelCustomEl) {
    modelCustomEl.addEventListener('input', () => {
      updateCurrentProviderModelTracking();
    });
  }

  if (btnAddCustomModel) {
    btnAddCustomModel.addEventListener('click', () => {
      const val = modelCustomEl?.value.trim();
      if (val) {
        saveCustomModel(val);
        setModelUI(val);
        showToast(`Saved custom model '${val}'`);
      }
    });
  }

  const memModelPresetEl = document.getElementById('settings-memory-model-preset');
  const memModelCustomEl = document.getElementById('settings-memory-model-custom');
  const btnAddMemCustomModel = document.getElementById('btn-add-mem-custom-model');

  function updateCurrentMemProviderModelTracking() {
    const activeMemProv = getSelectedMemRoute();
    if (activeMemProv !== 'inherit') {
      settingsMemProviderModels[activeMemProv] = getMemModelFromUI();
    }
  }

  if (memModelPresetEl) {
    memModelPresetEl.addEventListener('change', (e) => {
      const memCustomGroup = document.getElementById('mem-custom-model-input-group');
      if (e.target.value === 'custom') {
        memCustomGroup?.classList.remove('hidden');
      } else {
        memCustomGroup?.classList.add('hidden');
      }
      updateCurrentMemProviderModelTracking();
    });
  }

  if (memModelCustomEl) {
    memModelCustomEl.addEventListener('input', () => {
      updateCurrentMemProviderModelTracking();
    });
  }

  if (btnAddMemCustomModel) {
    btnAddMemCustomModel.addEventListener('click', () => {
      const val = memModelCustomEl?.value.trim();
      if (val) {
        saveCustomModel(val);
        setMemModelUI(val);
        showToast(`Saved custom memory model '${val}'`);
      }
    });
  }

  // Slider Live Value Displays
  const tempInput = document.getElementById('settings-temp');
  if (tempInput) tempInput.addEventListener('input', (e) => document.getElementById('temp-val-display').textContent = e.target.value);

  const freqInput = document.getElementById('settings-freq-penalty');
  if (freqInput) freqInput.addEventListener('input', (e) => document.getElementById('freq-penalty-display').textContent = e.target.value);

  const presInput = document.getElementById('settings-presence-penalty');
  if (presInput) presInput.addEventListener('input', (e) => document.getElementById('presence-penalty-display').textContent = e.target.value);

  const repInput = document.getElementById('settings-rep-penalty');
  if (repInput) repInput.addEventListener('input', (e) => document.getElementById('rep-penalty-display').textContent = e.target.value);

  const ctxInput = document.getElementById('settings-context-budget');
  const ctxNumInput = document.getElementById('settings-context-budget-num');
  const ctxDisplay = document.getElementById('context-budget-display');
  if (ctxInput) {
    ctxInput.addEventListener('input', (e) => {
      if (ctxNumInput) ctxNumInput.value = e.target.value;
      if (ctxDisplay) ctxDisplay.textContent = e.target.value;
    });
  }
  if (ctxNumInput) {
    ctxNumInput.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      if (!isNaN(val)) {
        if (ctxInput) ctxInput.value = Math.min(200000, Math.max(1000, val));
        if (ctxDisplay) ctxDisplay.textContent = val;
      }
    });
  }

  const maxHistoryInput = document.getElementById('settings-max-history');
  if (maxHistoryInput) maxHistoryInput.addEventListener('input', (e) => document.getElementById('max-history-display').textContent = e.target.value);

  const maxTokensInput = document.getElementById('settings-max-tokens');
  if (maxTokensInput) maxTokensInput.addEventListener('input', (e) => document.getElementById('max-tokens-display').textContent = e.target.value);

  const memBudgetSlider = document.getElementById('settings-memory-budget');
  const memBudgetNumInput = document.getElementById('settings-memory-budget-num');
  const memBudgetDisplay = document.getElementById('memory-budget-display');
  if (memBudgetSlider) {
    memBudgetSlider.addEventListener('input', (e) => {
      if (memBudgetNumInput) memBudgetNumInput.value = e.target.value;
      if (memBudgetDisplay) memBudgetDisplay.textContent = e.target.value;
    });
  }
  if (memBudgetNumInput) {
    memBudgetNumInput.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      if (!isNaN(val)) {
        if (memBudgetSlider) memBudgetSlider.value = Math.min(200000, Math.max(1000, val));
        if (memBudgetDisplay) memBudgetDisplay.textContent = val;
      }
    });
  }

  // Settings Save Listener
  if (btnSaveSettings) {
    btnSaveSettings.addEventListener('click', async () => {
      const openrouterKey = document.getElementById('settings-openrouter-key')?.value.trim() || '';
      const deepinfraKey = document.getElementById('settings-deepinfra-key')?.value.trim() || '';
      const lmstudioKey = document.getElementById('settings-lmstudio-key')?.value.trim() || '';
      const rawLmStudioUrl = document.getElementById('settings-lmstudio-url')?.value.trim() || '';
      const webBridgeKind = document.getElementById('settings-web-bridge-kind')?.value || 'deepseek';
      const provider = getActiveChatProvider();
      const memoryProvider = getSelectedMemRoute();

      let lmstudioUrl = '';
      if (rawLmStudioUrl) {
        try {
          lmstudioUrl = normalizeLmStudioBaseUrl(rawLmStudioUrl);
        } catch (err) {
          showToast(err.message, 'error');
          return;
        }
      } else if (provider === 'lmstudio' || memoryProvider === 'lmstudio') {
        showToast('Enter your LM Studio Server URL (e.g. http://100.x.y.z:1234/v1).', 'error');
        return;
      }

      settingsProviderModels[provider] = getModelFromUI();
      const model = settingsProviderModels[provider];
      const lastOpenRouterModel = settingsProviderModels.openrouter;
      const lastDeepInfraModel = settingsProviderModels.deepinfra;
      const lastWebBridgeModel = settingsProviderModels.webbridge;
      const lastLmStudioModel = settingsProviderModels.lmstudio;

      const temperature = parseFloat(tempInput?.value || 0.68);
      const frequencyPenalty = parseFloat(freqInput?.value || 0);
      const presencePenalty = parseFloat(presInput?.value || 0);
      const repetitionPenalty = parseFloat(repInput?.value || 1);
      const contextBudget = parseInt(ctxNumInput?.value || ctxInput?.value || 12000, 10);
      const maxMessageHistory = parseInt(document.getElementById('settings-max-history')?.value || 30, 10);
      const maxTokens = parseInt(maxTokensInput?.value || 1200, 10);

      if (memoryProvider !== 'inherit') {
        settingsMemProviderModels[memoryProvider] = getMemModelFromUI();
      }
      const memoryModel = memoryProvider === 'inherit' ? 'nvidia/nemotron-3-ultra-550b-a55b:free' : settingsMemProviderModels[memoryProvider];
      const lastMemOpenRouterModel = settingsMemProviderModels['openrouter'];
      const lastMemDeepInfraModel = settingsMemProviderModels['deepinfra'];
      const lastMemLmStudioModel = settingsMemProviderModels['lmstudio'];
      const memoryBudget = parseInt(memBudgetNumInput?.value || document.getElementById('settings-memory-budget')?.value || 5000, 10);

      if (model && !BUILTIN_PRESET_VALUES.has(model)) saveCustomModel(model);
      if (memoryModel && memoryProvider !== 'inherit' && !BUILTIN_PRESET_VALUES.has(memoryModel)) saveCustomModel(memoryModel);

      const activeThemeCard = document.querySelector('.theme-card.active');
      const theme = activeThemeCard?.getAttribute('data-theme-id') || 'whatsapp-dark';

      LocalDB.saveSettings({
        theme,
        openrouterKey,
        deepinfraKey,
        lmstudioUrl,
        lmstudioKey,
        webBridgeKind,
        provider,
        model,
        lastOpenRouterModel,
        lastDeepInfraModel,
        lastWebBridgeModel,
        lastLmStudioModel,
        temperature,
        frequencyPenalty,
        presencePenalty,
        repetitionPenalty,
        contextBudget,
        maxMessageHistory,
        maxTokens,
        memoryProvider,
        memoryModel,
        lastMemOpenRouterModel,
        lastMemDeepInfraModel,
        lastMemLmStudioModel,
        memoryBudget
      });

      await LocalDB.flushPendingSave();
      showToast('Settings saved successfully!');
      hideModal(settingsModal);
    });
  }

  if (btnUserProfile) btnUserProfile.addEventListener('click', () => { loadSettingsIntoUI(); updateLmStudioMixedContentHint(); showModal(settingsModal); });
  if (btnCloseSettingsModal) btnCloseSettingsModal.addEventListener('click', () => hideModal(settingsModal));
  if (btnCancelSettings) btnCancelSettings.addEventListener('click', () => hideModal(settingsModal));

  // -------------------------------------------------------------
  // Retry Modal Handlers
  // -------------------------------------------------------------
  let pendingRetryMsgId = null;
  let pendingRetryGroupId = null;

  const retryModalEl = document.getElementById('retry-instruction-modal');
  const retryInputEl = document.getElementById('retry-instruction-input');
  const btnCloseRetryModal = document.getElementById('btn-close-retry-modal');
  const btnCancelRetryModal = document.getElementById('btn-cancel-retry-modal');
  const btnConfirmRetry = document.getElementById('btn-confirm-retry');

  function openRetryModal(msgId, existingInstruction = '') {
    pendingRetryMsgId = msgId;

    pendingRetryGroupId = activeGroupId;
    let instructionToUse = existingInstruction || '';
    if (!instructionToUse && msgId) {
      const targetMsg = activeGroupId
        ? LocalDB.getGroupMessages(activeGroupId).find(message => message.id === msgId)
        : LocalDB.getMessages(activePersonaId).find(message => message.id === msgId);
      if (targetMsg?.retryInstruction) instructionToUse = targetMsg.retryInstruction;
    }

    if (retryInputEl) retryInputEl.value = instructionToUse;
    if (retryModalEl) {
      showModal(retryModalEl);
      setTimeout(() => {
        if (retryInputEl) {
          retryInputEl.focus();
          if (instructionToUse) retryInputEl.select();
        }
      }, 100);
    }
  }

  function closeRetryModal() {
    pendingRetryMsgId = null;
    pendingRetryGroupId = null;
    if (retryInputEl) retryInputEl.value = '';
    if (retryModalEl) hideModal(retryModalEl);
  }

  if (btnCloseRetryModal) btnCloseRetryModal.addEventListener('click', closeRetryModal);
  if (btnCancelRetryModal) btnCancelRetryModal.addEventListener('click', closeRetryModal);

  if (btnConfirmRetry) {
    btnConfirmRetry.addEventListener('click', () => {
      const msgId = pendingRetryMsgId;
      const retryGroupId = pendingRetryGroupId;
      const instruction = retryInputEl ? retryInputEl.value.trim() : '';
      closeRetryModal();
      if (retryGroupId && msgId) {
        retryGroupMessage(retryGroupId, msgId, instruction);
        return;
      }
      if (msgId) {
        retryMessage(msgId, instruction);
      }
    });
  }

  if (retryInputEl) {
    retryInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (btnConfirmRetry) btnConfirmRetry.click();
      }
    });
  }

  // -------------------------------------------------------------
  // UI Rendering: Contact List & Status
  // -------------------------------------------------------------
  const OFFLINE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour

  function isPersonaOffline(persona) {
    if (!persona) return true;
    if (generatingPersonas[persona.id]) return false;

    let lastTs = persona.lastTimestamp;
    if (lastTs === undefined) {
      const msgs = LocalDB.getMessages(persona.id) || [];
      const lastMsg = msgs[msgs.length - 1];
      const rawTs = lastMsg && lastMsg.timestamp ? new Date(lastMsg.timestamp).getTime() : (persona.createdAt ? new Date(persona.createdAt).getTime() : 0);
      lastTs = isNaN(rawTs) ? 0 : rawTs;
    }

    if (!lastTs || lastTs <= 0) return true;
    return (Date.now() - lastTs) > OFFLINE_THRESHOLD_MS;
  }

  function updateGenerationControls() {
    const isGenerating = activeGroupId
      ? !!generatingGroups[activeGroupId]
      : !!(activePersonaId && generatingPersonas[activePersonaId]);
    btnSend.classList.toggle('hidden', isGenerating);
    btnStopGeneration.classList.toggle('hidden', !isGenerating);
    if (!isGenerating) btnStopGeneration.disabled = false;
    updateGroupCharacterTrayState();
  }

  function updateGroupCharacterTrayState() {
    if (!groupCharacterTray || !activeGroupId) return;
    const isGenerating = !!generatingGroups[activeGroupId];
    groupCharacterTray.querySelectorAll('.character-tray-chip').forEach(button => {
      const isSelectedTyping = isGenerating && button.dataset.personaId === activeGroupTrayPersonaId;
      button.disabled = isGenerating;
      button.classList.toggle('is-typing', isSelectedTyping);
      const status = button.querySelector('.character-tray-status');
      if (status) {
        status.classList.toggle('typing', isSelectedTyping);
        status.classList.toggle('online', !isSelectedTyping && status.dataset.baseStatus === 'online');
        status.classList.toggle('offline', !isSelectedTyping && status.dataset.baseStatus === 'offline');
        status.title = isSelectedTyping ? 'Typing...' : status.dataset.baseStatus;
      }
      button.setAttribute('aria-busy', isSelectedTyping ? 'true' : 'false');
    });
  }

  function renderGroupCharacterTray(groupId = activeGroupId) {
    if (!groupCharacterTray || !groupId) {
      groupCharacterTray?.classList.add('hidden');
      if (groupCharacterTray) groupCharacterTray.innerHTML = '';
      return;
    }
    const group = LocalDB.getGroup(groupId);
    const members = (group?.memberIds || []).map(personaId => LocalDB.getPersona(personaId)).filter(Boolean);
    if (!members.length) {
      groupCharacterTray.classList.add('hidden');
      groupCharacterTray.innerHTML = '';
      return;
    }
    groupCharacterTray.innerHTML = `
      <span class="character-tray-caption" title="Prompt a character to respond">
        <i class="fa-solid fa-comment-dots"></i><span>Prompt</span>
      </span>
      ${members.map(persona => {
        // Group members are available participants; only active generation changes the tray status.
        const baseStatus = 'online';
        const statusLabel = 'Online';
        return `
        <button type="button" class="character-tray-chip" data-persona-id="${escapeHtml(persona.id)}" title="Prompt ${escapeHtml(persona.name)} to respond (${statusLabel})" aria-label="Prompt ${escapeHtml(persona.name)} to respond. Status: ${statusLabel}" aria-busy="false">
          <span class="character-tray-avatar">
            <img src="${escapeHtml(persona.avatarUrl || './uploads/default-avatar.svg')}" alt="" onerror="this.onerror=null; this.src='./uploads/default-avatar.svg';">
            <span class="character-tray-status ${baseStatus}" data-base-status="${baseStatus}" title="${statusLabel}"></span>
          </span>
          <span class="character-tray-name">${escapeHtml(persona.name)}</span>
        </button>
      `;
      }).join('')}
    `;
    groupCharacterTray.querySelectorAll('.character-tray-chip').forEach(button => {
      button.addEventListener('click', () => promptGroupCharacter(button.dataset.personaId));
    });
    groupCharacterTray.classList.remove('hidden');
    updateGroupCharacterTrayState();
  }

  function updateHeaderStatus(personaId) {
    if (!personaId || personaId !== activePersonaId) return;

    const persona = LocalDB.getPersona(personaId);
    if (!persona) return;

    const headerBadgeEl = document.getElementById('header-online-badge');

    if (generatingPersonas[personaId]) {
      currentStatusEl.textContent = 'typing...';
      currentStatusEl.className = 'status-subtitle typing';
      if (headerBadgeEl) {
        headerBadgeEl.classList.remove('offline');
        headerBadgeEl.title = 'Online';
      }
    } else {
      const offline = isPersonaOffline(persona);
      if (offline) {
        currentStatusEl.textContent = 'offline';
        currentStatusEl.className = 'status-subtitle offline';
        if (headerBadgeEl) {
          headerBadgeEl.classList.add('offline');
          headerBadgeEl.title = 'Offline';
        }
      } else {
        currentStatusEl.textContent = 'online';
        currentStatusEl.className = 'status-subtitle';
        if (headerBadgeEl) {
          headerBadgeEl.classList.remove('offline');
          headerBadgeEl.title = 'Online';
        }
      }
    }
  }

  function getGroupAvatarMembers(group) {
    return (group?.memberIds || [])
      .map(personaId => LocalDB.getPersona(personaId))
      .filter(Boolean);
  }

  function renderGroupAvatarTiles(group) {
    const members = getGroupAvatarMembers(group);
    const visibleMembers = members.slice(0, 4);
    const overflow = members.length - visibleMembers.length;
    const tiles = visibleMembers.map(persona => {
      const avatar = escapeHtml(persona.avatarUrl || './uploads/default-avatar.svg');
      const initial = escapeHtml((persona.name || '?').trim().charAt(0).toUpperCase());
      return `<span class="group-avatar-tile" title="${escapeHtml(persona.name)}">
        <img src="${avatar}" alt="${escapeHtml(persona.name)}" onerror="this.onerror=null; this.src='./uploads/default-avatar.svg';">
        <span class="group-avatar-initial">${initial}</span>
      </span>`;
    }).join('');
    const fallback = !tiles
      ? '<span class="group-avatar-empty"><i class="fa-solid fa-user-group"></i></span>'
      : '';
    const overflowBadge = overflow
      ? `<span class="group-avatar-overflow">+${overflow}</span>`
      : '';
    return `${tiles}${fallback}${overflowBadge}`;
  }

  function renderGroupAvatarHtml(group, sizeClass = 'contact-group-avatar') {
    const members = getGroupAvatarMembers(group);
    const memberNames = members.map(persona => persona.name).join(', ');
    return `<span class="group-avatar group-avatar-collage ${sizeClass}" data-member-count="${members.length}" aria-label="${escapeHtml(group?.name || 'Group')}${memberNames ? `, members: ${escapeHtml(memberNames)}` : ''}" title="${escapeHtml(memberNames || 'No current members')}">${renderGroupAvatarTiles(group)}</span>`;
  }

  function setCurrentGroupAvatar(group) {
    if (!currentGroupAvatarEl) return;
    const members = getGroupAvatarMembers(group);
    currentGroupAvatarEl.className = 'group-avatar group-avatar-collage header-group-avatar';
    currentGroupAvatarEl.dataset.memberCount = members.length;
    currentGroupAvatarEl.setAttribute('aria-label', `${group?.name || 'Group'}${members.length ? `, members: ${members.map(persona => persona.name).join(', ')}` : ''}`);
    currentGroupAvatarEl.title = members.map(persona => persona.name).join(', ') || 'No current members';
    currentGroupAvatarEl.innerHTML = renderGroupAvatarTiles(group);
  }

  function clearCurrentGroupAvatar() {
    if (!currentGroupAvatarEl) return;
    currentGroupAvatarEl.className = 'group-avatar header-group-avatar hidden';
    currentGroupAvatarEl.removeAttribute('aria-label');
    currentGroupAvatarEl.title = '';
    currentGroupAvatarEl.innerHTML = '<i class="fa-solid fa-user-group"></i>';
  }

  function renderContactList(personaList = LocalDB.getPersonas(), groupList = LocalDB.getGroups()) {
    contactListEl.innerHTML = '';
    const entries = [
      ...(groupList || []).map(group => ({ type: 'group', data: group })),
      ...(personaList || []).map(persona => ({ type: 'persona', data: persona }))
    ].sort((left, right) => (right.data.lastTimestamp || 0) - (left.data.lastTimestamp || 0));

    if (!entries.length) {
      contactListEl.innerHTML = `<div style="padding: 20px; text-align: center; color: var(--text-muted); font-size: 13px;">No chats found.</div>`;
      return;
    }

    entries.forEach(({ type, data }) => {
      const isGroup = type === 'group';
      const isSelected = isGroup ? data.id === activeGroupId : data.id === activePersonaId;
      const isTyping = isGroup ? !!generatingGroups[data.id] : !!generatingPersonas[data.id];
      const offline = !isGroup && isPersonaOffline(data);
      const item = document.createElement('div');
      item.className = `contact-item ${isSelected ? 'active' : ''}`;
      item.dataset.id = data.id;
      item.dataset.type = type;
      item.title = data.name;

      const avatarHtml = isGroup
        ? renderGroupAvatarHtml(data)
        : `<div class="avatar-wrapper ${offline ? 'offline' : ''}">
            <img src="${data.avatarUrl || './uploads/default-avatar.svg'}" alt="${escapeHtml(data.name)}" class="contact-avatar" onerror="this.onerror=null; this.src='./uploads/default-avatar.svg';">
            <span class="online-badge ${offline ? 'offline' : ''}" title="${offline ? 'Offline' : 'Online'}"></span>
          </div>`;
      const groupMembers = isGroup
        ? data.memberIds.map(memberId => LocalDB.getPersona(memberId)?.name).filter(Boolean).join(', ')
        : '';
      item.innerHTML = `
        ${avatarHtml}
        <div class="contact-details">
          <div class="contact-top-row">
            <span class="contact-name">${isGroup ? '<i class="fa-solid fa-user-group contact-type-icon"></i>' : ''}${escapeHtml(data.name)}</span>
            <span class="contact-time">${data.lastMessageTime || ''}</span>
          </div>
          <div class="contact-snippet ${isTyping ? 'typing' : ''}">
            ${isTyping
              ? '<span style="color: #53bdeb; font-style: italic;">typing...</span>'
              : escapeHtml(data.lastMessageText || groupMembers || data.description)}
          </div>
        </div>
      `;

      item.addEventListener('click', () => isGroup ? selectGroup(data.id) : selectPersona(data.id));
      contactListEl.appendChild(item);
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', (event) => {
      const query = event.target.value.toLowerCase().trim();
      const filteredPersonas = personas.filter(persona =>
        persona.name.toLowerCase().includes(query)
        || (persona.description && persona.description.toLowerCase().includes(query))
      );
      const filteredGroups = LocalDB.getGroups().filter(group => {
        const memberNames = group.memberIds.map(memberId => LocalDB.getPersona(memberId)?.name || '').join(' ');
        return group.name.toLowerCase().includes(query) || memberNames.toLowerCase().includes(query);
      });
      renderContactList(filteredPersonas, filteredGroups);
    });
  }

  // -------------------------------------------------------------
  // Persona Selection & Active View
  // -------------------------------------------------------------
  function selectPersona(personaId, forceReRender = false) {
    const isSamePersona = activePersonaId === personaId && !activeGroupId;
    activePersonaId = personaId;
    activeGroupId = null;
    clearPendingGroupReply();
    renderGroupCharacterTray(null);
    const persona = LocalDB.getPersona(personaId);
    if (!persona) return;

    appContainerEl?.classList.add('chat-open');
    emptyStateEl.classList.add('hidden');
    activeChatViewEl.classList.remove('hidden');
    currentAvatarEl.classList.remove('hidden');
    currentGroupAvatarEl?.classList.add('hidden');
    currentAvatarEl.src = persona.avatarUrl || './uploads/default-avatar.svg';
    currentAvatarEl.onerror = () => { currentAvatarEl.src = './uploads/default-avatar.svg'; };
    currentNameEl.textContent = persona.name;
    clearCurrentGroupAvatar();
    document.getElementById('header-online-badge')?.classList.remove('hidden');
    btnEditPersona.title = 'Edit Contact Details';
    btnDeletePersonaHeader.title = 'Delete Contact';
    btnViewMemory.title = 'View Story Memory Log';
    btnExportChat.title = 'Export Chat JSON';
    const deleteIcon = btnDeletePersonaHeader.querySelector('i');
    if (deleteIcon) deleteIcon.className = 'fa-solid fa-user-xmark';

    updateHeaderStatus(personaId);
    updateMemorySummarizingUI(personaId);
    updateGenerationControls(personaId);
    renderContactList();

    if (!isSamePersona || forceReRender) renderChatFeed(personaId);
    else scrollToBottomIfNearBottom();
  }

  function updateGroupHeaderStatus(groupId) {
    if (!groupId || groupId !== activeGroupId) return;
    const group = LocalDB.getGroup(groupId);
    if (!group) return;
    if (generatingGroups[groupId]) return;
    const memberCount = group.memberIds
      .map(memberId => LocalDB.getPersona(memberId))
      .filter(Boolean)
      .length;
    currentStatusEl.textContent = `${memberCount} member${memberCount === 1 ? '' : 's'}`;
    currentStatusEl.className = 'status-subtitle';
  }

  function selectGroup(groupId, forceReRender = false) {
    const isSameGroup = activeGroupId === groupId && !activePersonaId;
    const group = LocalDB.getGroup(groupId);
    if (!group) return;
    activeGroupId = groupId;
    activePersonaId = null;
    clearPendingGroupReply();

    appContainerEl?.classList.add('chat-open');
    emptyStateEl.classList.add('hidden');
    activeChatViewEl.classList.remove('hidden');
    currentAvatarEl.classList.add('hidden');
    currentGroupAvatarEl?.classList.remove('hidden');
    document.getElementById('header-online-badge')?.classList.add('hidden');
    currentNameEl.textContent = group.name;
    setCurrentGroupAvatar(group);
    btnEditPersona.title = 'Manage Group';
    btnDeletePersonaHeader.title = 'Delete Group';
    btnViewMemory.title = 'View Group Memory Log';
    btnExportChat.title = 'Export Group Chat JSON';
    const deleteIcon = btnDeletePersonaHeader.querySelector('i');
    if (deleteIcon) deleteIcon.className = 'fa-solid fa-users-slash';
    renderGroupCharacterTray(groupId);
    updateGroupHeaderStatus(groupId);
    updateGenerationControls(`group:${groupId}`);
    renderContactList();

    if (!isSameGroup || forceReRender) renderGroupChatFeed(groupId);
    else scrollToBottomIfNearBottom();
  }

  const MESSAGE_BATCH_SIZE = 30;
  // Keep retry failures in the UI without changing the saved conversation.
  const failedResponseRetries = {};
  let activeMessagesList = [];
  let displayedMessageCount = 30;

  // A version is a snapshot of a message plus the messages that followed it.
  function makeVersionEntry(msg, trailing = []) {
    const { versions, versionIndex, ...rest } = msg;
    return { ...rest, trailing };
  }

  function switchMessageVersion(msgId, delta) {
    const personaId = activePersonaId;
    if (!personaId || activeGroupId || generatingPersonas[personaId]) return;
    const all = LocalDB.getMessages(personaId) || [];
    const idx = all.findIndex(m => m.id === msgId);
    if (idx === -1 || !all[idx].versions) return;
    const msg = all[idx];
    const target = msg.versionIndex + delta;
    if (target < 0 || target >= msg.versions.length) return;

    const versions = msg.versions.map(v => ({ ...v }));
    versions[msg.versionIndex] = makeVersionEntry(msg, all.slice(idx + 1));
    const { trailing = [], ...rest } = versions[target];
    versions[target] = { ...rest, trailing: [] };
    const switched = { ...rest, id: msg.id, sender: msg.sender, versions, versionIndex: target };

    const firstVisibleIndex = Math.max(0, activeMessagesList.length - displayedMessageCount);
    LocalDB.setMessages(personaId, [...all.slice(0, idx), switched, ...trailing]);
    delete failedResponseRetries[personaId];
    activeMessagesList = getActiveChatMessages();
    displayedMessageCount = activeMessagesList.length - Math.min(firstVisibleIndex, idx);
    renderCurrentMessageBatch();
  }

  function finalizeMessageVersions(personaId) {
    const all = LocalDB.getMessages(personaId) || [];
    if (!all.some(m => m.versions)) return;
    LocalDB.setMessages(personaId, all.map(m => {
      if (!m.versions) return m;
      const { versions, versionIndex, ...rest } = m;
      return rest;
    }));
  }

  function getActiveChatMessages() {
    if (activeGroupId) return LocalDB.getGroupMessages(activeGroupId) || [];
    if (activePersonaId) {
      const messages = activeStreamingState[activePersonaId]?.retryContext?.messages
        || LocalDB.getMessages(activePersonaId) || [];
      // After a failed retry, keep the later messages hidden so the error sits at the end.
      const failedId = failedResponseRetries[activePersonaId]?.messageId;
      const failedIdx = failedId ? messages.findIndex(m => m.id === failedId) : -1;
      return failedIdx === -1 ? messages : messages.slice(0, failedIdx + 1);
    }
    return [];
  }

  function renderChatFeed(personaId) {
    activeMessagesList = getActiveChatMessages();
    displayedMessageCount = Math.min(MESSAGE_BATCH_SIZE, activeMessagesList.length);
    userScrolledUp = false;
    renderCurrentMessageBatch();
    scrollToBottom();
  }

  function renderGroupChatFeed(groupId) {
    if (groupId !== activeGroupId) return;
    activeMessagesList = LocalDB.getGroupMessages(groupId) || [];
    displayedMessageCount = Math.min(MESSAGE_BATCH_SIZE, activeMessagesList.length);
    userScrolledUp = false;
    renderCurrentMessageBatch();
    scrollToBottom();
  }

  function renderCurrentMessageBatch(keepScrollPosition = false) {
    activeMessagesList = getActiveChatMessages();

    updateChatScrollIntent();
    const wasNearBottom = !userScrolledUp;
    const oldScrollHeight = chatFeedEl ? chatFeedEl.scrollHeight : 0;
    const oldScrollTop = chatFeedEl ? chatFeedEl.scrollTop : 0;
    const feedTop = chatFeedEl.getBoundingClientRect().top;
    const anchorBubble = (keepScrollPosition || !wasNearBottom)
      ? Array.from(chatFeedEl.querySelectorAll('.message-bubble[data-msg-id]'))
        .find(bubble => bubble.getBoundingClientRect().bottom > feedTop)
      : null;
    const anchorId = anchorBubble?.dataset.msgId;
    const anchorOffset = anchorBubble ? anchorBubble.getBoundingClientRect().top - feedTop : 0;

    chatFeedEl.innerHTML = '';

    const hasMoreOlder = activeMessagesList.length > displayedMessageCount;
    if (hasMoreOlder) {
      const remainingCount = activeMessagesList.length - displayedMessageCount;
      const loadBanner = document.createElement('div');
      loadBanner.id = 'load-older-messages-banner';
      loadBanner.style.cssText = 'text-align: center; padding: 10px 0; margin: 8px 0; font-size: 12px; color: var(--accent-green); cursor: pointer; user-select: none; font-weight: 500; transition: opacity 0.2s ease;';
      loadBanner.innerHTML = `<i class="fa-solid fa-clock-rotate-left"></i> Load older messages (${remainingCount} remaining)`;
      loadBanner.addEventListener('click', loadOlderMessages);
      chatFeedEl.appendChild(loadBanner);
    }

    const startIndex = Math.max(0, activeMessagesList.length - displayedMessageCount);
    const visibleMessages = activeMessagesList.slice(startIndex);
    const streamState = activePersonaId ? activeStreamingState[activePersonaId] : null;

    visibleMessages.forEach(msg => {
      const isContinuing = streamState?.isContinuation && streamState.assistantMsgId === msg.id;
      const bubble = appendMessageBubble(isContinuing ? { ...msg, text: streamState.fullText } : msg);
      if (isContinuing) {
        bubble.classList.add('streaming-ghost');
        streamState.bubbleEl = bubble;
      }
    });

    if (activePersonaId) {
      if (streamState && (streamState.fullText || streamState.oldRawText) && !streamState.isContinuation) {
        const ghostMsgObj = {
          id: streamState.assistantMsgId,
          sender: 'persona',
          text: streamState.fullText,
          timestamp: new Date().toISOString()
        };
        const ghostBubble = appendMessageBubble(ghostMsgObj);
        ghostBubble.classList.add('streaming-ghost');
        streamState.bubbleEl = ghostBubble;
        updateStreamingBubble(streamState);
      }
    }

    if ((activePersonaId && generatingPersonas[activePersonaId]) || (activeGroupId && generatingGroups[activeGroupId])) {
      showTypingIndicator();
    }

    const restoredAnchor = anchorId ? document.getElementById(anchorId) : null;
    if (restoredAnchor && chatFeedEl.contains(restoredAnchor)) {
      setChatScrollTop(chatFeedEl.scrollTop + restoredAnchor.getBoundingClientRect().top - feedTop - anchorOffset);
    } else if (keepScrollPosition) {
      const newScrollHeight = chatFeedEl.scrollHeight;
      setChatScrollTop(oldScrollTop + (newScrollHeight - oldScrollHeight));
    } else if (wasNearBottom) {
      scrollToBottom();
    } else {
      setChatScrollTop(oldScrollTop);
    }
    updateScrollBottomBtn();
  }

  function loadOlderMessages() {
    activeMessagesList = getActiveChatMessages();
    if (displayedMessageCount >= activeMessagesList.length) return;
    const oldStart = Math.max(0, activeMessagesList.length - displayedMessageCount);
    const oldScrollHeight = chatFeedEl.scrollHeight;
    const oldScrollTop = chatFeedEl.scrollTop;
    displayedMessageCount = Math.min(displayedMessageCount + MESSAGE_BATCH_SIZE, activeMessagesList.length);
    const newStart = Math.max(0, activeMessagesList.length - displayedMessageCount);
    const fragment = document.createDocumentFragment();
    activeMessagesList.slice(newStart, oldStart).forEach(msg => appendMessageBubble(msg, fragment));
    const banner = document.getElementById('load-older-messages-banner');
    chatFeedEl.insertBefore(fragment, banner ? banner.nextSibling : chatFeedEl.firstChild);
    const remainingCount = activeMessagesList.length - displayedMessageCount;
    if (banner && remainingCount) {
      banner.innerHTML = `<i class="fa-solid fa-clock-rotate-left"></i> Load older messages (${remainingCount} remaining)`;
    } else {
      banner?.remove();
    }
    setChatScrollTop(oldScrollTop + chatFeedEl.scrollHeight - oldScrollHeight);
    updateScrollBottomBtn();
  }

  function updateStreamingBubble(state) {
    const textEl = state.bubbleEl?.querySelector('.message-text');
    if (!textEl) return;
    const remaining = state.oldRawText ? state.oldRawText.slice(state.fullText.length) : '';
    textEl.dataset.rawText = state.fullText;
    textEl.innerHTML = formatMessageText(state.fullText)
      + (remaining ? `<span class="overwrite-ghost">${escapeHtml(remaining)}</span>` : '');
  }

  function scheduleStreamingRender(personaId) {
    const state = activeStreamingState[personaId];
    if (!state || state.renderFrame != null || activePersonaId !== personaId) return;
    state.renderFrame = requestAnimationFrame(() => {
      state.renderFrame = null;
      if (activeStreamingState[personaId] !== state || activePersonaId !== personaId) return;
      if (!state.bubbleEl || !chatFeedEl.contains(state.bubbleEl)) {
        if (state.isContinuation) return;
        state.bubbleEl = appendMessageBubble({
          id: state.assistantMsgId,
          sender: 'persona',
          text: state.fullText,
          timestamp: new Date().toISOString()
        });
        state.bubbleEl.classList.add('streaming-ghost');
        const typingIndicator = document.getElementById('typing-indicator-bubble');
        if (typingIndicator) chatFeedEl.insertBefore(state.bubbleEl, typingIndicator);
      }
      if (state.isContinuation) removeTypingIndicator();
      updateStreamingBubble(state);
      scrollToBottomIfNearBottom();
    });
  }

  let userScrolledUp = false;
  let lastHandledScrollTop = null;
  let isScrollLoading = false;

  if (chatFeedEl) {
    chatFeedEl.addEventListener('scroll', () => {
      updateChatScrollIntent();
      activeMessagesList = getActiveChatMessages();
      if (userScrolledUp && chatFeedEl.scrollTop <= 60 && displayedMessageCount < activeMessagesList.length) {
        if (!isScrollLoading) {
          isScrollLoading = true;
          loadOlderMessages();
          setTimeout(() => { isScrollLoading = false; }, 300);
        }
      }

      updateScrollBottomBtn();
    });

    chatFeedEl.addEventListener('wheel', (e) => {
      if (e.deltaY < 0) {
        userScrolledUp = true;
        updateScrollBottomBtn();
      }
    }, { passive: true });

    let touchStartY = 0;
    chatFeedEl.addEventListener('touchstart', (e) => {
      if (e.touches && e.touches[0]) {
        touchStartY = e.touches[0].clientY;
      }
    }, { passive: true });

    chatFeedEl.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches[0]) {
        const currentY = e.touches[0].clientY;
        if (currentY - touchStartY > 5) {
          userScrolledUp = true;
          updateScrollBottomBtn();
        }
      }
    }, { passive: true });
  }

  const scrollBottomBtn = document.getElementById('btn-scroll-bottom');
  if (scrollBottomBtn) {
    scrollBottomBtn.addEventListener('click', () => {
      scrollToBottom();
    });
  }

  function isNearBottom(threshold = 20) {
    if (!chatFeedEl) return true;
    const distanceToBottom = chatFeedEl.scrollHeight - chatFeedEl.scrollTop - chatFeedEl.clientHeight;
    return distanceToBottom <= threshold;
  }

  function scrollToBottom() {
    if (chatFeedEl) {
      userScrolledUp = false;
      setChatScrollTop(chatFeedEl.scrollHeight);
    }
    updateScrollBottomBtn();
  }

  function scrollToBottomIfNearBottom() {
    if (!chatFeedEl) return;
    updateChatScrollIntent();
    if (!userScrolledUp) {
      scrollToBottom();
    }
    updateScrollBottomBtn();
  }

  function setChatScrollTop(top) {
    chatFeedEl.scrollTop = top;
    lastHandledScrollTop = chatFeedEl.scrollTop;
  }

  function updateChatScrollIntent() {
    if (!chatFeedEl) return;
    // Content growth alone must not change whether we follow the latest message.
    if (lastHandledScrollTop !== null && Math.abs(chatFeedEl.scrollTop - lastHandledScrollTop) < 1) return;
    lastHandledScrollTop = chatFeedEl.scrollTop;
    userScrolledUp = !isNearBottom();
  }

  function updateScrollBottomBtn() {
    const btn = document.getElementById('btn-scroll-bottom');
    if (!btn) return;
    if (userScrolledUp || !isNearBottom(20)) {
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  }

  // -------------------------------------------------------------
  // Message Bubbles & Actions
  // -------------------------------------------------------------
  function cleanMarkdownSpam(text) {
    // Strip bold wrapper on full brackets: [**text**] or [**text]
    text = text.replace(/\[\*\*/g, '[').replace(/\*\*\]/g, ']');

    // Clean stuttering ** bold glitch (e.g. '**word **word')
    return text.split('\n').map(line => {
      if ((line.match(/\*\*/g) || []).length >= 4) {
        return line.replace(/\*\*([^\*\s]+)\s*\*\*/g, '$1 ').replace(/\*\*/g, '');
      }
      return line;
    }).join('\n');
  }
  function formatMessageText(str) {
    if (!str) return '';
    let text = str.trim();
    text = text.replace(/^""\s*/, '').replace(/^"\s*(?=[a-z\[])/i, '');
    
    if (typeof LocalDB !== 'undefined' && LocalDB.cleanBracketSpam) {
      text = LocalDB.cleanBracketSpam(text);
    }
    
    let escaped = escapeHtml(text);

    // Strip bold and italics completely
    escaped = escaped.replace(/\*\*/g, '');
    escaped = escaped.replace(/\*/g, '');
    escaped = escaped.replace(/__/g, '');
    escaped = escaped.replace(/_/g, '');

    // Helper to format action content: preserve quoted dialogue as normal text
    function formatActionContent(innerText) {
      if (!innerText.includes('&quot;')) {
        return `<span class="message-action">${innerText}</span>`;
      }
      const parts = innerText.split(/(&quot;[^&]*?&quot;)/g);
      const formattedParts = parts.map(part => {
        if (!part) return '';
        if (part.startsWith('&quot;') && part.endsWith('&quot;')) {
          return part;
        } else {
          return `<span class="message-action">${part}</span>`;
        }
      });
      return formattedParts.join('');
    }

    // Format single brackets [action]
    escaped = escaped.replace(/\[([^\]]+)\]/g, (match, innerText) => {
      return formatActionContent(innerText);
    });

    // Format unclosed brackets for streaming chunks
    escaped = escaped.replace(/(^|\s)\[([^\]<]+)$/g, (match, prefix, innerText) => {
      return prefix + formatActionContent(innerText);
    });

    escaped = escaped.replace(/\n/g, '<br>');
    return escaped;
  }

  function renderReactionsHtml(reactionsArray) {
    if (!Array.isArray(reactionsArray) || reactionsArray.length === 0) return '';
    const counts = {};
    reactionsArray.forEach(r => counts[r] = (counts[r] || 0) + 1);

    return `
      <div class="message-reactions">
        ${Object.entries(counts).map(([emoji, count]) => `
          <span class="reaction-badge">
            <span>${emoji}</span>
            ${count > 1 ? `<span class="reaction-count">${count}</span>` : ''}
          </span>
        `).join('')}
      </div>
    `;
  }

  function appendMessageBubble(msg, container = chatFeedEl) {
    const inGroup = !!activeGroupId;
    const isPersona = msg.sender === 'persona';
    const retryError = !inGroup && failedResponseRetries[activePersonaId]?.messageId === msg.id
      ? failedResponseRetries[activePersonaId] : null;
    const isStreaming = !inGroup && activeStreamingState[activePersonaId]?.assistantMsgId === msg.id;
    const messageText = msg.isError && retryError ? retryError.text : msg.text;
    const persona = inGroup && isPersona ? LocalDB.getPersona(msg.personaId) : null;
    const groupMessages = inGroup ? LocalDB.getGroupMessages(activeGroupId) : [];
    const replyTarget = inGroup && msg.replyToId
      ? groupMessages.find(message => message.id === msg.replyToId) || msg.replyToSnapshot || null
      : null;
    const senderName = isPersona ? (persona?.name || msg.personaName || 'Former member') : 'You';
    const senderHue = Math.floor(GroupChatCore.stableUnit(msg.personaId || senderName) * 360);
    const senderHtml = inGroup && isPersona
      ? `<div class="group-message-sender" style="color: hsl(${senderHue} 72% 70%)">${escapeHtml(senderName)}</div>`
      : '';
    const replySender = replyTarget
      ? (replyTarget.sender === 'persona'
        ? (LocalDB.getPersona(replyTarget.personaId)?.name || replyTarget.personaName || 'Former member')
        : 'You')
      : '';
    const replyHtml = replyTarget
      ? `<div class="message-reply-quote" data-reply-target="${escapeHtml(replyTarget.id)}">
          <strong>${escapeHtml(replySender)}</strong>
          <span>${escapeHtml(replyTarget.text)}</span>
        </div>`
      : '';

    const bubble = document.createElement('div');
    bubble.className = `message-bubble ${isPersona ? 'persona' : 'user'} ${msg.reactions?.length ? 'has-reactions' : ''}`;
    bubble.id = msg.id;
    bubble.dataset.msgId = msg.id;

    const timestamp = msg.timestamp ? new Date(msg.timestamp) : null;
    const timeStr = timestamp && !isNaN(timestamp.getTime()) ? chatTimeFormatter.format(timestamp) : 'Just now';

    let statusIcon = '';
    if (msg.sender === 'user') {
      const isRead = msg.isRead ? 'color: #53bdeb;' : 'color: rgba(241, 241, 241, 0.6);';
      const checkClass = msg.isRead ? 'fa-check-double' : 'fa-check';
      statusIcon = `<i class="fa-solid ${checkClass} msg-status-check" style="${isRead}"></i>`;
    }

    let errorRetryHtml = '';
    if (!inGroup && !isStreaming && (msg.isError || retryError)) {
      errorRetryHtml = `
        <div class="message-error-actions" style="margin-top: 10px;">
          <button class="btn-retry-error-msg" style="background: rgba(239, 68, 68, 0.25); border: 1px solid rgba(239, 68, 68, 0.5); color: #f87171; padding: 5px 14px; border-radius: 6px; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font-weight: 600;">
            <i class="fa-solid fa-rotate-right"></i> Retry Response
          </button>
        </div>
      `;
    }

    bubble.innerHTML = `
      <div class="bubble-content">
        ${senderHtml}
        ${replyHtml}
        <div class="message-text" data-raw-text="${escapeHtml(messageText)}" title="Double-click to edit text">${formatMessageText(messageText)}</div>
        ${retryError && !msg.isError && !isStreaming ? `<div class="message-generation-error" role="alert">${escapeHtml(retryError.text)}</div>` : ''}
        ${errorRetryHtml}
      </div>
      ${renderReactionsHtml(msg.reactions)}
      <div class="message-meta">
        <span>${timeStr}</span>
        ${statusIcon}
        ${!inGroup && !isStreaming && msg.versions?.length > 1 ? `
          <span class="version-switcher">
            <button class="version-btn version-prev" title="Previous version" ${msg.versionIndex === 0 ? 'disabled' : ''}><i class="fa-solid fa-chevron-left"></i></button>
            <span class="version-count">${msg.versionIndex + 1}/${msg.versions.length}</span>
            <button class="version-btn version-next" title="Next version" ${msg.versionIndex === msg.versions.length - 1 ? 'disabled' : ''}><i class="fa-solid fa-chevron-right"></i></button>
          </span>` : ''}
      </div>

      <div class="message-actions-toolbar">
        <button class="emoji-btn" data-emoji="❤️">❤️</button>
        <button class="emoji-btn" data-emoji="🔥">🔥</button>
        <button class="emoji-btn" data-emoji="😮">😮</button>
        <button class="emoji-btn" data-emoji="😂">😂</button>
        <button class="emoji-btn" data-emoji="🥺">🥺</button>
        <div class="toolbar-divider"></div>
        ${inGroup ? `
          <button class="action-btn reply-btn" title="Reply to this message">
            <i class="fa-solid fa-reply"></i>
          </button>
          ${isPersona ? `
            ${msg.isError ? '' : '<button class="action-btn continue-btn" title="Continue this character message"><i class="fa-solid fa-play"></i></button>'}
            <button class="action-btn retry-btn" title="Regenerate this character's response (Hold Shift for instant retry)">
              <i class="fa-solid fa-rotate"></i>
            </button>
          ` : `
            <button class="action-btn generate-btn" title="Regenerate group responses from this message">
              <i class="fa-solid fa-paper-plane"></i>
            </button>
          `}
        ` : isPersona ? `
          <button class="action-btn continue-btn" title="Continue persona generation">
            <i class="fa-solid fa-play"></i>
          </button>
          <button class="action-btn retry-btn" title="Regenerate this turn (Hold Shift for instant retry)">
            <i class="fa-solid fa-rotate"></i>
          </button>
        ` : `
          <button class="action-btn generate-btn" title="Generate persona response to this message">
            <i class="fa-solid fa-paper-plane"></i>
          </button>
        `}
        <button class="action-btn delete-btn" title="Delete message">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>
    `;

    const positionToolbar = () => {
      const toolbar = bubble.querySelector('.message-actions-toolbar');
      if (!toolbar || !chatFeedEl) return;
      const feedRect = chatFeedEl.getBoundingClientRect();
      const bubbleRect = bubble.getBoundingClientRect();
      const toolbarHeight = Math.max(toolbar.offsetHeight, 34);
      const spaceAbove = bubbleRect.top - feedRect.top;
      const spaceBelow = feedRect.bottom - bubbleRect.bottom;
      const toolbarClearance = toolbarHeight + 6;
      const toolbarFitsBelow = spaceBelow >= toolbarClearance;
      bubble.classList.toggle('toolbar-below', spaceAbove < toolbarClearance && toolbarFitsBelow);
    };
    bubble.addEventListener('pointerenter', positionToolbar);
    bubble.addEventListener('focusin', positionToolbar);
    bubble.addEventListener('touchstart', positionToolbar, { passive: true });

    // Touch: tap the bubble to open the action sheet; buttons only work once it is open.
    bubble.addEventListener('click', (e) => {
      if (!window.matchMedia('(hover: none), (pointer: coarse)').matches) return;
      if (e.target.closest('.message-actions-toolbar, button, a, img, video, audio, .message-reply-quote')) return;
      if (window.getSelection && String(window.getSelection()).length) return;
      const wasOpen = bubble.classList.contains('actions-open');
      document.querySelectorAll('.message-bubble.actions-open').forEach(el => el.classList.remove('actions-open'));
      if (!wasOpen) {
        positionToolbar();
        bubble.classList.add('actions-open');
      }
    });

    const errorRetryBtn = bubble.querySelector('.btn-retry-error-msg');
    if (errorRetryBtn) {
      errorRetryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const existingInstruction = retryError?.retryInstruction ?? msg.retryInstruction ?? '';
        if (inGroup) retryGroupMessage(activeGroupId, msg.id, existingInstruction);
        else retryMessage(msg.id, existingInstruction);
      });
    }

    bubble.querySelector('.version-prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      switchMessageVersion(msg.id, -1);
    });
    bubble.querySelector('.version-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      switchMessageVersion(msg.id, 1);
    });

    const replyBtn = bubble.querySelector('.reply-btn');
    if (replyBtn) {
      replyBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        setPendingGroupReply(msg);
      });
    }

    const replyQuote = bubble.querySelector('.message-reply-quote');
    if (replyQuote) {
      replyQuote.addEventListener('click', (event) => {
        event.stopPropagation();
        const target = document.getElementById(replyQuote.dataset.replyTarget);
        if (!target) return;
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        target.classList.remove('reply-highlight');
        requestAnimationFrame(() => target.classList.add('reply-highlight'));
      });
    }

    // Reactions
    const reactionBtns = bubble.querySelectorAll('.emoji-btn');
    reactionBtns.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleReaction(msg, btn.dataset.emoji, bubble);
      });
    });

    // Delete
    const deleteBtn = bubble.querySelector('.delete-btn');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteSingleMessage(msg.id, bubble);
      });
    }

    // Retry
    const retryBtn = bubble.querySelector('.retry-btn');
    if (retryBtn) {
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const existingInstruction = msg.retryInstruction || '';
        if (inGroup) {
          if (e.shiftKey || e.ctrlKey) retryGroupMessage(activeGroupId, msg.id, existingInstruction);
          else openRetryModal(msg.id, existingInstruction);
        } else if (e.shiftKey || e.ctrlKey) {
          retryMessage(msg.id, existingInstruction);
        } else {
          openRetryModal(msg.id, existingInstruction);
        }
      });
    }

    // Continue
    const continueBtn = bubble.querySelector('.continue-btn');
    if (continueBtn) {
      continueBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (inGroup) continueGroupMessage(msg, bubble);
        else continuePersonaMessage(msg, bubble);
      });
    }
    // Generate Response for User Message
    const generateBtn = bubble.querySelector('.generate-btn');
    if (generateBtn) {
      generateBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (inGroup) generateGroupResponseForUserMessage(msg.id);
        else generateResponseForUserMessage(msg.id);
      });
    }


    // Double Click & Touch Double Tap Inline Edit
    const textEl = bubble.querySelector('.message-text');
    textEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      enableInlineEdit(msg, textEl, bubble);
    });

    let lastTapTime = 0;
    let touchStartX = 0;
    let touchStartY = 0;

    textEl.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      }
    }, { passive: true });

    textEl.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 1) {
        const touch = e.changedTouches[0];
        const distX = Math.abs(touch.clientX - touchStartX);
        const distY = Math.abs(touch.clientY - touchStartY);
        if (distX > 10 || distY > 10) {
          lastTapTime = 0;
          return;
        }
      }
      const currentTime = Date.now();
      const tapLength = currentTime - lastTapTime;
      if (tapLength < 350 && tapLength > 0) {
        e.preventDefault();
        e.stopPropagation();
        enableInlineEdit(msg, textEl, bubble);
      }
      lastTapTime = currentTime;
    });

    container.appendChild(bubble);
    return bubble;
  }

  function isMobileDevice() {
    return window.innerWidth <= 768 || ('ontouchstart' in window && window.innerWidth <= 1024) || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  }

  function enableInlineEdit(msg, textEl, bubble) {
    if (bubble.classList.contains('editing')) return;
    bubble.classList.add('editing');

    const initialScrollTop = chatFeedEl ? chatFeedEl.scrollTop : 0;

    const originalText = textEl.dataset.rawText || msg.text;
    textEl.textContent = originalText;
    textEl.contentEditable = 'true';
    textEl.classList.add('message-text-editing');
    textEl.focus({ preventScroll: true });

    try {
      const range = document.createRange();
      range.selectNodeContents(textEl);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}

    if (chatFeedEl) {
      chatFeedEl.scrollTop = initialScrollTop;
    }

    if (isMobileDevice()) {
      setTimeout(() => {
        if (bubble.classList.contains('editing')) {
          textEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }, 150);
    }

    let isFinished = false;

    function saveAndExit(revert = false) {
      if (isFinished) return;
      isFinished = true;

      const exitScrollTop = chatFeedEl ? chatFeedEl.scrollTop : 0;

      textEl.removeEventListener('blur', handleBlur);
      textEl.removeEventListener('keydown', handleKeyDown);

      textEl.contentEditable = 'false';
      textEl.classList.remove('message-text-editing');
      bubble.classList.remove('editing');

      const newText = textEl.innerText.trim();
      if (!revert && newText && newText !== originalText) {
        msg.text = newText;
        textEl.dataset.rawText = newText;
        textEl.innerHTML = formatMessageText(newText);
        if (activeGroupId) LocalDB.updateGroupMessage(activeGroupId, msg.id, { text: newText });
        else LocalDB.updateMessage(activePersonaId, msg.id, { text: newText });
      } else {
        textEl.dataset.rawText = originalText;
        textEl.innerHTML = formatMessageText(originalText);
      }

      if (chatFeedEl) {
        chatFeedEl.scrollTop = exitScrollTop;
      }
    }

    function handleBlur() {
      saveAndExit(false);
    }

    function handleKeyDown(e) {
      if (e.key === 'Enter') {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          saveAndExit(false);
          return;
        }
        if (isMobileDevice()) {
          // On mobile, pressing Enter adds a newline instead of saving
          return;
        }
        if (!e.shiftKey) {
          e.preventDefault();
          saveAndExit(false);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        saveAndExit(true);
      }
    }

    textEl.addEventListener('blur', handleBlur);
    textEl.addEventListener('keydown', handleKeyDown);
  }

  function toggleReaction(msg, emoji, bubble) {
    msg.reactions = msg.reactions || [];
    const idx = msg.reactions.indexOf(emoji);
    if (idx > -1) {
      msg.reactions.splice(idx, 1);
    } else {
      msg.reactions.push(emoji);
    }

    if (activeGroupId) LocalDB.updateGroupMessage(activeGroupId, msg.id, { reactions: msg.reactions });
    else LocalDB.updateMessage(activePersonaId, msg.id, { reactions: msg.reactions });

    const existingReactionsEl = bubble.querySelector('.message-reactions');
    if (existingReactionsEl) existingReactionsEl.remove();

    if (msg.reactions.length > 0) {
      const container = bubble.querySelector('.bubble-content') || bubble;
      container.insertAdjacentHTML('beforeend', renderReactionsHtml(msg.reactions));
      bubble.classList.add('has-reactions');
    } else {
      bubble.classList.remove('has-reactions');
    }
  }

  function deleteSingleMessage(msgId, bubble) {
    showConfirmDialog({
      title: 'Delete Message',
      message: 'Are you sure you want to delete this message?',
      confirmText: 'Delete',
      danger: true,
      onConfirm: () => {
        bubble.remove();
        if (activeGroupId) {
          LocalDB.deleteGroupMessage(activeGroupId, msgId);
          activeMessagesList = LocalDB.getGroupMessages(activeGroupId) || [];
        } else {
          LocalDB.deleteMessage(activePersonaId, msgId);
          activeMessagesList = LocalDB.getMessages(activePersonaId) || [];
        }
        displayedMessageCount = Math.min(displayedMessageCount, activeMessagesList.length);
        renderContactList();
      }
    });
  }

  function showTypingIndicator() {

    removeTypingIndicator();
    const indicator = document.createElement('div');
    indicator.className = 'message-bubble persona typing-indicator-bubble';
    indicator.id = 'typing-indicator-bubble';
    indicator.innerHTML = `
      <span class="typing-dot"></span>
      <span class="typing-dot"></span>
      <span class="typing-dot"></span>
    `;
    chatFeedEl.appendChild(indicator);
  }

  function removeTypingIndicator() {
    const elements = document.querySelectorAll('#typing-indicator-bubble, .typing-indicator-bubble');
    elements.forEach(el => el.remove());
  }

  // -------------------------------------------------------------
  // AI Streaming Generators: Send, Retry, Continue
  // -------------------------------------------------------------
  async function promptGroupCharacter(personaId) {
    const groupId = activeGroupId;
    const group = groupId ? LocalDB.getGroup(groupId) : null;
    if (!group || generatingGroups[groupId] || !group.memberIds.includes(personaId)) return;
    const characterPrompt = {
      id: `character-prompt-${crypto.randomUUID()}`,
      sender: 'user',
      text: '',
      isNudge: true,
      isCharacterPrompt: true,
      ...(pendingGroupReply ? {
        replyToId: pendingGroupReply.id,
        replyToSnapshot: { ...pendingGroupReply }
      } : {})
    };
    clearPendingGroupReply();
    await generateGroupResponses(groupId, null, {
      userMessage: characterPrompt,
      forcedPersonaId: personaId,
      selectionReason: 'manual-character'
    });
  }
  function setPendingGroupReply(message) {
    if (!activeGroupId || !message) return;
    const sender = message.sender === 'persona'
      ? (LocalDB.getPersona(message.personaId)?.name || message.personaName || 'Former member')
      : 'yourself';
    pendingGroupReply = {
      id: message.id,
      sender: message.sender,
      personaId: message.personaId || null,
      personaName: message.personaName || LocalDB.getPersona(message.personaId)?.name || null,
      text: message.text
    };
    replyComposerSender.textContent = `Replying to ${sender}`;
    replyComposerText.textContent = message.text;
    replyComposer.classList.remove('hidden');
    messageInput.focus();
  }

  function clearPendingGroupReply() {
    pendingGroupReply = null;
    replyComposer?.classList.add('hidden');
    if (replyComposerSender) replyComposerSender.textContent = 'Replying to';
    if (replyComposerText) replyComposerText.textContent = '';
  }

  async function sendGroupMessage() {
    const groupId = activeGroupId;
    const text = messageInput.value.trim();
    if (!groupId || generatingGroups[groupId]) return;
    if (!text) {
      const nudge = {
        id: `group-nudge-${crypto.randomUUID()}`,
        sender: 'user',
        text: '',
        isNudge: true,
        ...(pendingGroupReply ? {
          replyToId: pendingGroupReply.id,
          replyToSnapshot: { ...pendingGroupReply }
        } : {})
      };
      clearPendingGroupReply();
      await generateGroupResponses(groupId, null, { userMessage: nudge });
      return;
    }
    const userMessage = {
      id: `gmsg-${crypto.randomUUID()}`,
      sender: 'user',
      text,
      timestamp: new Date().toISOString(),
      ...(pendingGroupReply ? {
        replyToId: pendingGroupReply.id,
        replyToSnapshot: { ...pendingGroupReply }
      } : {})
    };

    LocalDB.addGroupMessage(groupId, userMessage);
    messageInput.value = '';
    messageInput.style.height = 'auto';
    clearPendingGroupReply();
    renderGroupChatFeed(groupId);
    renderContactList();
    await generateGroupResponses(groupId, userMessage.id);
  }

  async function sendMessage() {
    if (activeGroupId) return sendGroupMessage();
    const text = messageInput.value.trim();
    if (!activePersonaId || generatingPersonas[activePersonaId]) return;
    if (!text) {
      const msgs = LocalDB.getMessages(activePersonaId);
      if (msgs && msgs.length > 0) {
        const lastMsg = msgs[msgs.length - 1];
        if (lastMsg && (lastMsg.sender === 'user' || lastMsg.isError)) {
          userScrolledUp = false;
          scrollToBottom();
          await generatePersonaResponse(activePersonaId);
        }
      }
      return;
    }

    const targetPersonaId = activePersonaId;
    const userMsgId = `msg-${Date.now()}`;
    const userMsg = {
      id: userMsgId,
      sender: 'user',
      text: text,
      timestamp: new Date().toISOString()
    };

    const hadHiddenMessages = !!failedResponseRetries[targetPersonaId];
    delete failedResponseRetries[targetPersonaId];
    finalizeMessageVersions(targetPersonaId);
    LocalDB.addMessage(targetPersonaId, userMsg);
    if (activePersonaId === targetPersonaId) {
      activeMessagesList = LocalDB.getMessages(targetPersonaId) || [];
      displayedMessageCount++;
    }
    messageInput.value = '';
    messageInput.style.height = 'auto';

    if (hadHiddenMessages) renderChatFeed(targetPersonaId);
    else appendMessageBubble(userMsg);
    scrollToBottom();

    // Trigger auto memory summarization after user's message is added,
    // confirming acceptance of the previous persona response.
    const persona = LocalDB.getPersona(targetPersonaId);
    const settings = LocalDB.getSettings();
    const allMsgs = LocalDB.getMessages(targetPersonaId);
    const msgsSinceSync = allMsgs.length - ConversationMemory.syncStart(persona, allMsgs);

    if (msgsSinceSync >= MEMORY_AUTO_SYNC_INTERVAL) {
      triggerMemorySummarization(persona, allMsgs, settings);
    } else {
      const msgsLeft = MEMORY_AUTO_SYNC_INTERVAL - msgsSinceSync;
      logEvent('MEMORY', `User message sent (${allMsgs.length} total). Messages since last sync: ${msgsSinceSync}/${MEMORY_AUTO_SYNC_INTERVAL}. Next auto-summarization in ${msgsLeft} message(s).`);
    }

    await generatePersonaResponse(targetPersonaId);
  }

  async function generatePersonaResponse(personaId, overridePromptMessages = null, customInstruction = '', retiringBubble = null, oldRawText = '', retryContext = null) {
    if (generatingPersonas[personaId]) return;
    generatingPersonas[personaId] = true;

    const storedPersona = LocalDB.getPersona(personaId);
    if (!storedPersona) {
      generatingPersonas[personaId] = false;
      return;
    }
    const persona = retryContext
      ? { ...storedPersona, storyMemory: LocalDB.getEffectiveMemory(personaId, retryContext.messages) }
      : storedPersona;
    delete failedResponseRetries[personaId];

    const controller = new AbortController();
    generationControllers[personaId] = controller;
    updateGenerationControls(personaId);

    // Remove any trailing error message before generating new response
    const existingMsgs = LocalDB.getMessages(personaId);
    if (!retryContext && existingMsgs && existingMsgs.length > 0) {
      const lastMsg = existingMsgs[existingMsgs.length - 1];
      if (lastMsg?.isError) {
        LocalDB.deleteMessage(personaId, lastMsg.id);
        if (activePersonaId === personaId) {
          document.getElementById(lastMsg.id)?.remove();
          activeMessagesList = LocalDB.getMessages(personaId) || [];
          displayedMessageCount = Math.min(displayedMessageCount, activeMessagesList.length);
        }
      }
    }

    // Mark user messages as read (double blue checkmark)
    const activeMsgs = retryContext?.messages || LocalDB.getMessages(personaId);
    let markedRead = false;
    activeMsgs.forEach(m => {
      if (m.sender === 'user' && !m.isRead) {
        m.isRead = true;
        markedRead = true;
        if (activePersonaId === personaId) {
          const userBubble = document.getElementById(m.id);
          if (userBubble) {
            const checkIcon = userBubble.querySelector('.msg-status-check');
            if (checkIcon) {
              checkIcon.className = 'fa-solid fa-check-double msg-status-check';
              checkIcon.style.color = '#53bdeb';
            }
          }
        }
      }
    });
    if (markedRead) LocalDB.saveRaw(LocalDB.getRaw());

    if (activePersonaId === personaId) {
      showTypingIndicator();
      currentStatusEl.textContent = 'typing...';
      currentStatusEl.className = 'status-subtitle typing';
      if (retryContext || retiringBubble) scrollToBottomIfNearBottom();
      else scrollToBottom();
    }
    renderContactList(LocalDB.getPersonas());

    const assistantMsgId = retryContext?.originalMsg?.id || retiringBubble?.dataset.msgId || `msg-${Date.now()}`;
    activeStreamingState[personaId] = {
      assistantMsgId: assistantMsgId,
      fullText: '',
      oldRawText,
      retryContext,
      bubbleEl: null
    };
    let assistantText = '';

    // Pre-assign retiring bubble as stream target so chunk 1 hits it directly
    if (retiringBubble && document.body.contains(retiringBubble)) {
      retiringBubble.querySelector('.message-error-actions')?.remove();
      retiringBubble.querySelector('.message-generation-error')?.remove();
      retiringBubble.classList.add('streaming-ghost');
      activeStreamingState[personaId].bubbleEl = retiringBubble;
    } else if (retryContext && activePersonaId === personaId) {
      renderCurrentMessageBatch();
    }

    try {
      const settings = LocalDB.getSettings();
      const messages = retryContext?.messages || LocalDB.getMessages(personaId);
      const extraSteering = customInstruction && customInstruction.trim()
        ? `\n\n[STEERING INSTRUCTION FOR THIS TURN]: You MUST specifically follow this custom direction from the user for this response turn: "${customInstruction.trim()}".`
        : '';
      const promptMessages = overridePromptMessages || preparePromptMessages(persona, messages, settings, extraSteering);

      assistantText = await streamAiCompletion(promptMessages, settings, (chunkText) => {
        const state = activeStreamingState[personaId];
        if (state) {
          state.fullText += chunkText;
          scheduleStreamingRender(personaId);
        }
      }, false, {
        threadId: `${window.location.origin}|${personaId}:chat`,
        messageId: messages[messages.length - 1]?.id || '',
        instructionRevision: JSON.stringify([persona.name || '', persona.description || '', persona.systemPrompt || '']),
        mode: 'chat'
      }, controller.signal);
      controller.signal.throwIfAborted();
      if (!assistantText.trim()) throw new Error('AI model returned an empty response.');

      const finalAssistantMsg = {
        id: assistantMsgId,
        sender: 'persona',
        text: assistantText,
        timestamp: new Date().toISOString(),
        ...(customInstruction && customInstruction.trim() ? { retryInstruction: customInstruction.trim() } : {})
      };
      let committedMsg = finalAssistantMsg;
      const retriedMsg = retryContext?.originalMsg;
      if (retriedMsg && !retriedMsg.isError) {
        // Keep every version (with the messages that followed it) until the user sends a new message.
        const saved = LocalDB.getMessages(personaId) || [];
        const savedIdx = saved.findIndex(m => m.id === assistantMsgId);
        const current = savedIdx === -1 ? retriedMsg : saved[savedIdx];
        const trailing = savedIdx === -1 ? [] : saved.slice(savedIdx + 1);
        const versions = (current.versions || [makeVersionEntry(current)]).map(v => ({ ...v }));
        const currentIndex = current.versions ? current.versionIndex : 0;
        versions[currentIndex] = makeVersionEntry(current, trailing);
        versions.push(makeVersionEntry(finalAssistantMsg));
        committedMsg = { ...finalAssistantMsg, versions, versionIndex: versions.length - 1 };
      }
      if (retryContext) LocalDB.setMessages(personaId, [...messages, committedMsg]);
      else LocalDB.addMessage(personaId, committedMsg);
      if (activePersonaId === personaId) {
        activeMessagesList = LocalDB.getMessages(personaId) || [];
        if (!retryContext) displayedMessageCount++;
      }


    } catch (err) {
      const wasCancelled = err?.name === 'AbortError';
      if (!wasCancelled) console.error('Streaming error:', err);
      if (activePersonaId === personaId) {
        removeTypingIndicator();
      }

      if (!wasCancelled) {
        const errorMsgObj = {
          id: `err-${Date.now()}`,
          sender: 'persona',
          text: `⚠️ Error generating response: ${err.message || err}`,
          timestamp: new Date().toISOString(),
          isError: true,
          ...(customInstruction && customInstruction.trim() ? { retryInstruction: customInstruction.trim() } : {})
        };
        if (retryContext?.originalMsg) {
          failedResponseRetries[personaId] = {
            messageId: retryContext.originalMsg.id,
            text: errorMsgObj.text,
            retryInstruction: customInstruction.trim()
          };
        } else {
          LocalDB.addMessage(personaId, errorMsgObj);
          if (activePersonaId === personaId) {
            activeMessagesList = LocalDB.getMessages(personaId) || [];
            displayedMessageCount++;
          }
        }
      } else if (!retryContext) {
        const partialText = activeStreamingState[personaId]?.fullText || '';
        if (partialText.trim()) {
          LocalDB.addMessage(personaId, {
            id: assistantMsgId,
            sender: 'persona',
            text: partialText,
            timestamp: new Date().toISOString(),
            ...(customInstruction && customInstruction.trim() ? { retryInstruction: customInstruction.trim() } : {})
          });
          if (activePersonaId === personaId) {
            activeMessagesList = LocalDB.getMessages(personaId) || [];
            displayedMessageCount++;
          }
        }
      }
    } finally {
      const state = activeStreamingState[personaId];
      if (state?.renderFrame != null) cancelAnimationFrame(state.renderFrame);
      if (state && state.bubbleEl && document.body.contains(state.bubbleEl) && activePersonaId !== personaId) {
        state.bubbleEl.remove();
      }
      delete activeStreamingState[personaId];
      generatingPersonas[personaId] = false;
      delete generationControllers[personaId];
      updateGenerationControls(personaId);
      if (activePersonaId === personaId) {
        if (retryContext) {
          const firstVisibleIndex = Math.max(0, retryContext.messages.length - displayedMessageCount);
          activeMessagesList = getActiveChatMessages();
          displayedMessageCount = activeMessagesList.length - firstVisibleIndex;
        }
        renderCurrentMessageBatch();
        updateHeaderStatus(personaId);
      }
      renderContactList(LocalDB.getPersonas());
    }
  }

  async function generateGroupResponses(groupId, userMessageId, options = {}) {
    if (generatingGroups[groupId]) return [];
    const group = LocalDB.getGroup(groupId);
    const userMessage = options.userMessage
      || LocalDB.getGroupMessages(groupId).find(message => message.id === userMessageId);
    if (!group || !userMessage || userMessage.sender !== 'user') return [];

    const controller = new AbortController();
    generatingGroups[groupId] = true;
    generationControllers[`group:${groupId}`] = controller;
    if (userMessageId) LocalDB.updateGroupMessage(groupId, userMessageId, { isRead: true });

    const replyTarget = userMessage.replyToId
      ? LocalDB.getGroupMessages(groupId).find(message => message.id === userMessage.replyToId) || userMessage.replyToSnapshot || null
      : null;
    const groupPersonas = group.memberIds.map(personaId => LocalDB.getPersona(personaId)).filter(Boolean);
    const personalMessages = Object.fromEntries(
      groupPersonas.map(persona => [persona.id, LocalDB.getMessages(persona.id)])
    );
    let selected = GroupChatCore.selectResponders({
      group,
      personas: groupPersonas,
      messages: LocalDB.getGroupMessages(groupId),
      userMessage,
      replyTarget,
      personalMessages
    });
    if (options.forcedPersonaId) {
      selected = groupPersonas.some(persona => persona.id === options.forcedPersonaId)
        ? [{ personaId: options.forcedPersonaId, score: 1000, reason: options.selectionReason || 'manual-retry' }]
        : [];
    }
    const responses = [];
    const errors = [];
    activeGroupTrayPersonaId = selected[0]?.personaId || null;

    if (activeGroupId === groupId) {
      currentStatusEl.textContent = selected.length
        ? `${groupPersonas.find(persona => persona.id === selected[0].personaId)?.name || 'Someone'} is typing...`
        : 'online';
      currentStatusEl.className = 'status-subtitle typing';
      showTypingIndicator();
      updateGenerationControls(`group:${groupId}`);
    }

    try {
      for (const selection of selected) {
        if (controller.signal.aborted) break;
        const persona = LocalDB.getPersona(selection.personaId);
        const currentGroup = LocalDB.getGroup(groupId);
        if (!persona || !currentGroup?.memberIds.includes(persona.id)) continue;

        if (activeGroupId === groupId) {
          currentStatusEl.textContent = `${persona.name} is typing...`;
          activeGroupTrayPersonaId = persona.id;
          updateGroupCharacterTrayState();
        }

        const memberNameById = Object.fromEntries(
          currentGroup.memberIds.map(memberId => [memberId, LocalDB.getPersona(memberId)?.name || 'Former member'])
        );
        const promptGroup = {
          ...currentGroup,
          memberNameById,
          memberNames: Object.values(memberNameById)
        };
        const liveMessages = LocalDB.getGroupMessages(groupId).map(message => ({
          ...message,
          personaName: message.personaId ? memberNameById[message.personaId] : null
        }));
        let promptMessages = GroupChatCore.buildCharacterPrompt({
          persona,
          group: promptGroup,
          groupMemory: currentGroup.groupMemory,
          groupMessages: liveMessages,
          personalMessages: personalMessages[persona.id],
          userMessage,
          replyTarget: replyTarget ? {
            ...replyTarget,
            personaName: replyTarget.personaId ? memberNameById[replyTarget.personaId] : null
          } : null,
          selectionReason: selection.reason
        });
        if (options.customInstruction?.trim()) {
          promptMessages = [
            ...promptMessages,
            {
              role: 'user',
              content: `Additional instruction for ${persona.name}'s response only: ${options.customInstruction.trim()}`
            }
          ];
        }

        try {
          const settings = LocalDB.getSettings();
          const completionSettings = {
            ...settings,
            maxTokens: Math.min(parseInt(settings.groupMaxTokens, 10) || 450, 700)
          };
          const bridgeContext = {
            threadId: `${window.location.origin}|group:${groupId}:${persona.id}`,
            messageId: userMessage.id || '',
            memory: `${persona.storyMemory || ''}\n\n${currentGroup.groupMemory || ''}`,
            instructionRevision: JSON.stringify([
              currentGroup.name,
              currentGroup.memberIds,
              persona.name,
              persona.description || '',
              persona.systemPrompt || ''
            ]),
            mode: 'group-chat'
          };
          let text = '';
          let attemptPrompt = promptMessages;
          for (let attempt = 0; attempt < 3 && !text; attempt += 1) {
            const rawText = await streamAiCompletion(
              attemptPrompt,
              completionSettings,
              null,
              false,
              { ...bridgeContext, instructionRevision: `${bridgeContext.instructionRevision}|attempt:${attempt + 1}` },
              controller.signal
            );
            text = GroupChatCore.sanitizeCharacterOutput(rawText, persona.name, promptGroup.memberNames);
            if (!text && attempt < 2) {
              logEvent('GROUP_CHAT', `Retrying explanatory or multi-speaker output from ${persona.name}`);
              attemptPrompt = [
                ...promptMessages,
                {
                  role: 'user',
                  content: `Reply as ${persona.name} now. Do not explain, analyze, summarize, list messages, or mention instructions. Return only: <message>${persona.name}'s actual group-chat message</message>`
                }
              ];
            }
          }
          if (!text) throw new Error(`${persona.name} returned no usable in-character message.`);

          const isDirectResponse = replyTarget?.sender === 'persona' && replyTarget.personaId === persona.id;
          const response = {
            id: `gmsg-${crypto.randomUUID()}`,
            sender: 'persona',
            personaId: persona.id,
            personaName: persona.name,
            text,
            timestamp: new Date().toISOString(),
            ...(!userMessageId && userMessage.isNudge ? { nudgeTrigger: true, characterPromptTrigger: !!userMessage.isCharacterPrompt } : {}),
            ...(userMessageId ? { respondingToId: userMessageId } : {}),
            ...(options.customInstruction?.trim() ? { retryInstruction: options.customInstruction.trim() } : {}),
            ...(userMessageId && isDirectResponse ? {
              replyToId: userMessageId,
              replyToSnapshot: {
                id: userMessage.id,
                sender: 'user',
                personaId: null,
                personaName: null,
                text: userMessage.text
              }
            } : {})
          };
          LocalDB.addGroupMessage(groupId, response);
          responses.push(response);
          if (activeGroupId === groupId) renderGroupChatFeed(groupId);
        } catch (error) {
          if (error?.name === 'AbortError') break;
          const errorMessage = error.message || String(error);
          errors.push({ personaId: persona.id, message: errorMessage });
          LocalDB.addGroupMessage(groupId, {
            id: `gerr-${crypto.randomUUID()}`,
            sender: 'persona',
            personaId: persona.id,
            personaName: persona.name,
            text: `⚠️ ${persona.name} could not respond: ${errorMessage}`,
            timestamp: new Date().toISOString(),
            isError: true,
            ...(!userMessageId && userMessage.isNudge ? { nudgeTrigger: true, characterPromptTrigger: !!userMessage.isCharacterPrompt } : {}),
            ...(userMessageId ? { respondingToId: userMessageId } : {}),
            ...(options.customInstruction?.trim() ? { retryInstruction: options.customInstruction.trim() } : {})
          });
          logEvent('GROUP_CHAT', `${persona.name} response skipped: ${errorMessage}`);
        }
      }
      const updatedGroup = LocalDB.getGroup(groupId);
      const updatedMessages = LocalDB.getGroupMessages(groupId);
      const messagesSinceMemory = Math.max(updatedMessages.length - (updatedGroup?.lastSyncedMessageCount || 0), 0);
      if (!controller.signal.aborted && messagesSinceMemory >= MEMORY_AUTO_SYNC_INTERVAL) {
        triggerGroupMemorySummarization(groupId);
      }
    } finally {
      generatingGroups[groupId] = false;
      activeGroupTrayPersonaId = null;
      delete generationControllers[`group:${groupId}`];
      if (activeGroupId === groupId) {
        removeTypingIndicator();
        updateGroupHeaderStatus(groupId);
        updateGenerationControls(`group:${groupId}`);
        renderGroupChatFeed(groupId);
        if (errors.length && !responses.length) {
          showToast(errors[0].message, 'error');
        }
      }
      renderContactList();
    }
    return responses;
  }

  function findGroupTriggerMessage(messages, responseIndex) {
    const response = messages[responseIndex];
    if (response?.respondingToId) {
      const trigger = messages.find(message => message.id === response.respondingToId && message.sender === 'user');
      if (trigger) return trigger;
    }
    for (let index = responseIndex - 1; index >= 0; index -= 1) {
      if (messages[index].sender === 'user') return messages[index];
    }
    return null;
  }

  async function retryGroupMessage(groupId, messageId, customInstruction = '') {
    if (!groupId || generatingGroups[groupId]) return;
    const messages = LocalDB.getGroupMessages(groupId);
    const responseIndex = messages.findIndex(message => message.id === messageId && message.sender === 'persona');
    if (responseIndex < 0) return;
    const response = messages[responseIndex];
    const trigger = findGroupTriggerMessage(messages, responseIndex);
    const nudge = !trigger && response.nudgeTrigger
      ? { id: `group-nudge-${crypto.randomUUID()}`, sender: 'user', text: '', isNudge: true, isCharacterPrompt: !!response.characterPromptTrigger }
      : null;
    if (!trigger && !nudge) return;

    LocalDB.setGroupMessages(groupId, messages.slice(0, responseIndex));
    if (activeGroupId === groupId) renderGroupChatFeed(groupId);
    const replacements = await generateGroupResponses(groupId, trigger?.id || null, {
      userMessage: nudge || undefined,
      forcedPersonaId: response.personaId,
      customInstruction,
      selectionReason: response.characterPromptTrigger ? 'manual-character' : 'manual-retry'
    });
    if (!replacements.length) {
      LocalDB.setGroupMessages(groupId, messages);
      if (activeGroupId === groupId) renderGroupChatFeed(groupId);
    }
  }

  async function generateGroupResponseForUserMessage(messageId) {
    const groupId = activeGroupId;
    if (!groupId || generatingGroups[groupId]) return;
    const messages = LocalDB.getGroupMessages(groupId);
    const targetIndex = messages.findIndex(message => message.id === messageId && message.sender === 'user');
    if (targetIndex < 0) return;
    const originalMessages = messages;
    LocalDB.setGroupMessages(groupId, messages.slice(0, targetIndex + 1));
    renderGroupChatFeed(groupId);
    const responses = await generateGroupResponses(groupId, messageId);
    if (!responses.length) {
      LocalDB.setGroupMessages(groupId, originalMessages);
      renderGroupChatFeed(groupId);
    }
  }

  async function continueGroupMessage(message, bubble) {
    const groupId = activeGroupId;
    if (!groupId || generatingGroups[groupId] || message.sender !== 'persona') return;
    const messages = LocalDB.getGroupMessages(groupId);
    const responseIndex = messages.findIndex(item => item.id === message.id);
    if (responseIndex < 0) return;
    const storedTrigger = findGroupTriggerMessage(messages, responseIndex);
    const trigger = storedTrigger || (message.nudgeTrigger
      ? { id: `group-nudge-${crypto.randomUUID()}`, sender: 'user', text: '', isNudge: true, isCharacterPrompt: !!message.characterPromptTrigger }
      : null);
    const persona = LocalDB.getPersona(message.personaId);
    const group = LocalDB.getGroup(groupId);
    if (!trigger || !persona || !group) return;

    const controller = new AbortController();
    generatingGroups[groupId] = true;
    generationControllers[`group:${groupId}`] = controller;
    updateGenerationControls();
    showTypingIndicator();
    currentStatusEl.textContent = `${persona.name} is typing...`;
    currentStatusEl.className = 'status-subtitle typing';

    activeGroupTrayPersonaId = persona.id;
    updateGroupCharacterTrayState();
    try {
      const memberNameById = Object.fromEntries(
        group.memberIds.map(memberId => [memberId, LocalDB.getPersona(memberId)?.name || 'Former member'])
      );
      const promptGroup = {
        ...group,
        memberNameById,
        memberNames: Object.values(memberNameById)
      };
      const replyTarget = trigger.replyToId
        ? messages.find(item => item.id === trigger.replyToId) || trigger.replyToSnapshot || null
        : null;
      let promptMessages = GroupChatCore.buildCharacterPrompt({
        persona,
        group: promptGroup,
        groupMemory: group.groupMemory,
        groupMessages: messages.map(item => ({
          ...item,
          personaName: item.personaId ? memberNameById[item.personaId] : null
        })),
        personalMessages: LocalDB.getMessages(persona.id),
        userMessage: trigger,
        replyTarget,
        selectionReason: message.characterPromptTrigger ? 'manual-character' : 'manual-retry'
      });
      promptMessages = [
        ...promptMessages,
        {
          role: 'user',
          content: `Continue ${persona.name}'s existing group message below. Add only new content that follows naturally. Do not repeat, summarize, or rewrite the existing text. Do not use a speaker label.\n\nEXISTING MESSAGE:\n${message.text}`
        }
      ];
      const settings = LocalDB.getSettings();
      const rawText = await streamAiCompletion(promptMessages, {
        ...settings,
        maxTokens: Math.min(parseInt(settings.groupMaxTokens, 10) || 450, 700)
      }, null, false, {
        threadId: `${window.location.origin}|group:${groupId}:${persona.id}`,
        messageId: message.id,
        memory: `${persona.storyMemory || ''}\n\n${group.groupMemory || ''}`,
        instructionRevision: `group-continuation-v1|${message.id}`,
        mode: 'group-chat'
      }, controller.signal);
      const continuation = GroupChatCore.sanitizeCharacterOutput(rawText, persona.name, promptGroup.memberNames);
      if (!continuation) throw new Error(`${persona.name} returned no usable continuation.`);
      LocalDB.updateGroupMessage(groupId, message.id, { text: `${message.text}\n\n${continuation}` });
    } catch (error) {
      if (error?.name !== 'AbortError') showToast(error.message || String(error), 'error');
    } finally {
      generatingGroups[groupId] = false;
      activeGroupTrayPersonaId = null;
      delete generationControllers[`group:${groupId}`];
      if (activeGroupId === groupId) {
        removeTypingIndicator();
        updateGroupHeaderStatus(groupId);
        updateGenerationControls();
        renderGroupChatFeed(groupId);
      }
      renderContactList();
    }
  }
  async function retryMessage(msgId, customInstruction = '') {
    const targetPersonaId = activePersonaId;
    if (!targetPersonaId || generatingPersonas[targetPersonaId]) return;

    const msgs = LocalDB.getMessages(targetPersonaId);
    const targetIdx = msgs.findIndex(m => m.id === msgId);
    if (targetIdx === -1) return;

    const originalMsg = msgs[targetIdx];
    const oldBubble = document.getElementById(msgId);
    const retryContext = { originalMsg, messages: msgs.slice(0, targetIdx) };
    const firstVisibleIndex = Math.max(0, msgs.length - displayedMessageCount);
    activeMessagesList = retryContext.messages;
    displayedMessageCount = Math.max(0, targetIdx - firstVisibleIndex);

    // Preview the replacement without changing the saved conversation.
    if (oldBubble) {
      let next = oldBubble.nextElementSibling;
      while (next) {
        const toRemove = next;
        next = next.nextElementSibling;
        if (toRemove.id !== 'typing-indicator-bubble') toRemove.remove();
      }
      displayedMessageCount = chatFeedEl.querySelectorAll('.message-bubble[data-msg-id]').length - 1;
    }

    await generatePersonaResponse(targetPersonaId, null, customInstruction, oldBubble, originalMsg.text || '', retryContext);
  }

  function restoreRetryBackupsOnLoad() {
    try {
      const keysToCheck = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('retry_backup_')) keysToCheck.push(key);
      }
      for (const key of keysToCheck) {
        try {
          const backup = JSON.parse(localStorage.getItem(key));
          if (!backup || !backup.personaId || !backup.originalMsg) {
            localStorage.removeItem(key);
            continue;
          }
          const { personaId, originalMsg, trailing = [] } = backup;
          const currentMsgs = LocalDB.getMessages(personaId) || [];
          const trailingIds = new Set(trailing.map(message => message.id));
          const hasReplacement = currentMsgs.some(message => message.sender === 'persona'
            && !message.isError
            && !trailingIds.has(message.id) && message.timestamp > originalMsg.timestamp);
          if (!hasReplacement && !currentMsgs.some(message => message.id === originalMsg.id)) {
            const prefix = currentMsgs.filter(message => !trailingIds.has(message.id)
              && !(message.isError && message.timestamp > originalMsg.timestamp));
            LocalDB.setMessages(personaId, [...prefix, originalMsg, ...trailing]);
          }
          localStorage.removeItem(key);
        } catch (e) {
          try { localStorage.removeItem(key); } catch (_) {}
        }
      }
    } catch (e) {}
  }
  async function generateResponseForUserMessage(msgId) {
    const targetPersonaId = activePersonaId;
    if (!targetPersonaId || generatingPersonas[targetPersonaId]) return;

    const msgs = LocalDB.getMessages(targetPersonaId);
    if (!msgs || msgs.length === 0) return;

    const targetIdx = msgs.findIndex(m => m.id === msgId);
    if (targetIdx === -1) return;
    const response = msgs[targetIdx + 1];
    const originalMsg = response?.sender === 'persona' ? response : null;
    const retryContext = { originalMsg, messages: msgs.slice(0, targetIdx + 1) };
    activeMessagesList = retryContext.messages;
    displayedMessageCount = Math.min(MESSAGE_BATCH_SIZE, activeMessagesList.length);

    scrollToBottom();
    await generatePersonaResponse(targetPersonaId, null, '', null, originalMsg?.text || '', retryContext);
  }


  function joinContinuation(original, addition) {
    const gap = /[.!?\]"”]$/.test(original) && /^[\p{L}\p{N}\[“"]/u.test(addition) ? '\n\n' : '';
    return original + gap + addition;
  }

  async function continuePersonaMessage(msg, bubble) {
    const targetPersonaId = activePersonaId;
    if (!targetPersonaId || generatingPersonas[targetPersonaId]) return;
    generatingPersonas[targetPersonaId] = true;
    const controller = new AbortController();
    generationControllers[targetPersonaId] = controller;
    updateGenerationControls(targetPersonaId);
    const originalText = msg.text;
    activeStreamingState[targetPersonaId] = {
      assistantMsgId: msg.id,
      fullText: originalText,
      bubbleEl: bubble,
      isContinuation: true
    };
    bubble.classList.add('streaming-ghost');

    if (activePersonaId === targetPersonaId) {
      showTypingIndicator();
      updateHeaderStatus(targetPersonaId);
      scrollToBottom();
    }

    let streamedText = '';

    try {
      const settings = LocalDB.getSettings();
      const messages = LocalDB.getMessages(targetPersonaId);
      const index = messages.findIndex(message => message.id === msg.id);
      if (index < 0) return;
      const history = messages.slice(0, index + 1);
      const persona = {
        ...LocalDB.getPersona(targetPersonaId),
        storyMemory: LocalDB.getEffectiveMemory(targetPersonaId, history)
      };
      const promptMessages = preparePromptMessages(persona, history, settings,
        'Continue the last reply from its final line. Return only the new text.');

      const appendedText = await streamAiCompletion(promptMessages, settings, (chunk) => {
        streamedText += chunk;
        const state = activeStreamingState[targetPersonaId];
        if (state) state.fullText = joinContinuation(originalText, streamedText);
        scheduleStreamingRender(targetPersonaId);
      }, false, {
        // The web bridge keeps its own conversation and would otherwise continue from the newest reply.
        threadId: index < messages.length - 1
          ? `${window.location.origin}|${targetPersonaId}:continue:${msg.id}`
          : `${window.location.origin}|${targetPersonaId}:chat`,
        messageId: msg.id,
        instructionRevision: JSON.stringify([persona.name || '', persona.description || '', persona.systemPrompt || '']),
        mode: 'continue'
      }, controller.signal);

      const updatedText = joinContinuation(originalText, appendedText);
      msg.text = updatedText;
      LocalDB.updateMessage(targetPersonaId, msg.id, { text: updatedText });

    } catch (err) {
      if (err?.name === 'AbortError') {
        if (streamedText) {
          const updatedText = joinContinuation(originalText, streamedText);
          msg.text = updatedText;
          LocalDB.updateMessage(targetPersonaId, msg.id, { text: updatedText });
        }
      } else {
        console.error('Continue error:', err);
        showAlertDialog({
          title: 'Generation Failed',
          message: err.message,
          icon: 'error'
        });
      }
    } finally {
      const state = activeStreamingState[targetPersonaId];
      if (state?.renderFrame != null) cancelAnimationFrame(state.renderFrame);
      delete activeStreamingState[targetPersonaId];
      generatingPersonas[targetPersonaId] = false;
      delete generationControllers[targetPersonaId];
      updateGenerationControls(targetPersonaId);
      if (activePersonaId === targetPersonaId) {
        renderCurrentMessageBatch();
        updateHeaderStatus(targetPersonaId);
      }
    }
  }

  // Periodic Status Refresh (Updates online/offline indicator dynamically every 30s)
  setInterval(() => {
    renderContactList();
    if (activePersonaId) updateHeaderStatus(activePersonaId);
    else if (activeGroupId) updateGroupHeaderStatus(activeGroupId);
  }, 30000);

  // -------------------------------------------------------------
  // Input Auto-Resizing & Event Listeners
  // -------------------------------------------------------------
  btnSend.addEventListener('click', sendMessage);
  btnStopGeneration.addEventListener('click', () => {
    const controllerKey = activeGroupId ? `group:${activeGroupId}` : activePersonaId;
    const controller = generationControllers[controllerKey];
    if (!controller) return;
    btnStopGeneration.disabled = true;
    controller.abort();
  });
  if (btnCancelReply) btnCancelReply.addEventListener('click', clearPendingGroupReply);

  messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        sendMessage();
        return;
      }
      if (isMobileDevice()) {
        // On mobile, Enter key adds a new line instead of submitting.
        // For submitting, user presses Ctrl+Enter or the send button.
        return;
      }
      if (!e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    }
  });

  messageInput.addEventListener('input', () => {
    messageInput.style.height = 'auto';
    messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + 'px';
  });

  // Mobile & Fullscreen Mode Soft-Keyboard Visual Viewport Handler
  if (window.visualViewport) {
    const handleVisualViewportChange = () => {

      const activeChatView = document.getElementById('active-chat-view');
      const appContainer = document.querySelector('.app-container');
      const isFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const isMobile = isMobileDevice() || isFullscreen;

      if (isMobile && activeChatView) {
        const vpHeight = window.visualViewport.height;
        activeChatView.style.height = `${vpHeight}px`;
        if (appContainer && isFullscreen) {
          appContainer.style.height = `${vpHeight}px`;
        }

        const editingBubble = document.querySelector('.message-bubble.editing');
        if (editingBubble) {
          const editingText = editingBubble.querySelector('.message-text');
          if (editingText) {
            editingText.scrollIntoView({ block: 'nearest' });
          }
        } else if (document.activeElement === messageInput) {
          scrollToBottomIfNearBottom();
        }
      }
    };

    window.visualViewport.addEventListener('resize', handleVisualViewportChange);
    window.visualViewport.addEventListener('scroll', () => {
      if (document.activeElement === messageInput) {
        window.scrollTo(0, 0);
      }
    });
  }

  messageInput.addEventListener('focus', () => {
    const isFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (window.innerWidth <= 768 || isFullscreen) {
      if (window.visualViewport) {
        const activeChatView = document.getElementById('active-chat-view');
        if (activeChatView) {
          activeChatView.style.height = `${window.visualViewport.height}px`;
        }
      }
      setTimeout(() => {
        messageInput.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        scrollToBottom();
      }, 250);
    }
  });

  messageInput.addEventListener('blur', () => {
    const isFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (!isFullscreen && window.innerWidth <= 768) {
      const activeChatView = document.getElementById('active-chat-view');
      if (activeChatView) {
        activeChatView.style.height = '';
      }
    }
  });

  // Header Actions
  if (btnExportChat) {
    btnExportChat.addEventListener('click', () => {
      if (activeGroupId) exportGroupChatJson(activeGroupId);
      else exportChatJson(activePersonaId);
    });
  }

  if (btnClearChat) {
    btnClearChat.addEventListener('click', () => {
      const group = activeGroupId ? LocalDB.getGroup(activeGroupId) : null;
      const persona = activePersonaId ? LocalDB.getPersona(activePersonaId) : null;
      if (!group && !persona) return;
      showConfirmDialog({
        title: 'Clear Chat History',
        message: group
          ? `Clear all messages and group memory for ${group.name}?`
          : `Clear all message history for ${persona?.name || 'this contact'}?`,
        confirmText: group ? 'Clear History & Memory' : 'Clear History',
        danger: true,
        onConfirm: () => {
          if (group) {
            LocalDB.clearGroup(group.id, true);
            clearPendingGroupReply();
            renderGroupChatFeed(group.id);
          } else {
            LocalDB.clearChat(persona.id);
            renderChatFeed(persona.id);
          }
          renderContactList();
        }
      });
    });
  }

  if (btnDeletePersonaHeader) {
    btnDeletePersonaHeader.addEventListener('click', () => {
      if (activeGroupId) {
        confirmDeleteGroup(activeGroupId);
        return;
      }
      if (!activePersonaId) return;
      const persona = LocalDB.getPersona(activePersonaId);
      showConfirmDialog({
        title: 'Delete Contact',
        message: `Are you sure you want to permanently delete ${persona?.name || 'this contact'} and all their messages?`,
        confirmText: 'Delete Contact',
        danger: true,
        onConfirm: () => {
          LocalDB.deletePersona(activePersonaId);
          activePersonaId = null;
          activeChatViewEl.classList.add('hidden');
          emptyStateEl.classList.remove('hidden');
          loadPersonas();
        }
      });
    });
  }

  if (btnViewMemory) {
    btnViewMemory.addEventListener('click', () => {
      const group = activeGroupId ? LocalDB.getGroup(activeGroupId) : null;
      const persona = activePersonaId ? LocalDB.getPersona(activePersonaId) : null;
      if (!group && !persona) return;
      const messages = group ? LocalDB.getGroupMessages(group.id) : LocalDB.getMessages(persona.id);
      const memoryPromptTextarea = document.getElementById('memory-prompt-textarea');
      const memoryPromptGroup = document.getElementById('memory-prompt-group');
      const memoryTitle = document.getElementById('memory-modal-title');
      const memoryHelp = document.getElementById('memory-help-text');
      memoryTextarea.value = group ? group.groupMemory || '' : persona.storyMemory || '';
      memoryPromptGroup?.classList.toggle('hidden', !!group);
      if (memoryPromptTextarea) memoryPromptTextarea.value = group ? '' : persona.memoryPrompt || '';
      if (memoryTitle) memoryTitle.innerHTML = `<i class="fa-solid fa-brain"></i> ${group ? 'Group Memory Log' : 'Story Memory Log'}`;
      if (memoryHelp) {
        memoryHelp.textContent = group
          ? 'This group-only memory records key events visible in this chat. It does not update or expose personal-chat memories.'
          : 'This persistent story memory is automatically updated every 12 messages and anchors future personal-chat turns.';
      }

      const totalMessages = messages.length;
      const lastSyncedCount = group ? group.lastSyncedMessageCount || 0 : ConversationMemory.syncStart(persona, messages);
      const messagesSinceSync = Math.max(totalMessages - lastSyncedCount, 0);
      const messagesRemaining = Math.max(MEMORY_AUTO_SYNC_INTERVAL - messagesSinceSync, 0);
      const lastSyncEl = document.getElementById('memory-last-sync-time');
      const turnsLeftEl = document.getElementById('memory-turns-remaining');
      if (lastSyncEl) {
        lastSyncEl.textContent = (group || persona).lastMemorySyncTime
          ? new Date((group || persona).lastMemorySyncTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })
          : 'Never';
      }
      if (turnsLeftEl) {
        turnsLeftEl.textContent = messagesRemaining === 0
          ? 'Ready to sync'
          : `${messagesRemaining} message${messagesRemaining === 1 ? '' : 's'} left`;
      }
      if (persona) updateMemorySummarizingUI(persona.id);
      showModal(memoryModal);
    });
  }

  if (btnCloseMemoryModal) btnCloseMemoryModal.addEventListener('click', () => hideModal(memoryModal));
  if (btnCloseMemory) btnCloseMemory.addEventListener('click', () => hideModal(memoryModal));

  const btnForceSummarize = document.getElementById('btn-force-summarize-memory');
  if (btnForceSummarize) {
    btnForceSummarize.addEventListener('click', async () => {
      if (activeGroupId) {
        const key = `group:${activeGroupId}`;
        if (!memorySummarizingState[key] && LocalDB.getGroupMessages(activeGroupId).length) {
          await triggerGroupMemorySummarization(activeGroupId);
        }
        return;
      }
      if (!activePersonaId || memorySummarizingState[activePersonaId]) return;
      const persona = LocalDB.getPersona(activePersonaId);
      const messages = LocalDB.getMessages(activePersonaId) || [];
      if (persona && messages.length) {
        if (ConversationMemory.syncStart(persona, messages) === messages.length) {
          showToast('Story memory is up to date.', 'info');
          return;
        }
        await triggerMemorySummarization(persona, messages, LocalDB.getSettings(), true);
      }
    });
  }

  if (btnSaveMemory) {
    btnSaveMemory.addEventListener('click', () => {
      if (activeGroupId) {
        const messages = LocalDB.getGroupMessages(activeGroupId);
        LocalDB.updateGroupMemory(activeGroupId, memoryTextarea.value, messages.at(-1)?.id || null);
      } else if (activePersonaId) {
        const messages = LocalDB.getMessages(activePersonaId) || [];
        const memoryPromptTextarea = document.getElementById('memory-prompt-textarea');
        LocalDB.updateMemory(activePersonaId, memoryTextarea.value, messages.at(-1)?.id || null);
        LocalDB.updatePersona(activePersonaId, {
          lastMemorySyncTime: new Date().toISOString(),
          lastSyncedMessageCount: messages.length,
          lastMemorySyncMessageId: messages.at(-1)?.id || null,
          memoryPrompt: memoryPromptTextarea ? memoryPromptTextarea.value.trim() : ''
        });
      } else {
        return;
      }
      showAlertDialog({
        title: 'Memory Saved',
        message: activeGroupId ? 'Group memory updated successfully.' : 'Story memory log updated successfully.'
      });
      hideModal(memoryModal);
    });
  }

  // Load Default Template Triggers
  const btnLoadDefaultSysprompt = document.getElementById('btn-load-default-sysprompt');
  const btnLoadDefaultMemprompt = document.getElementById('btn-load-default-memprompt');
  const btnLoadDefaultMempromptModal = document.getElementById('btn-load-default-memprompt-modal');

  if (btnLoadDefaultSysprompt) {
    btnLoadDefaultSysprompt.addEventListener('click', () => {
      const sysPromptEl = document.getElementById('form-system-prompt');
      if (sysPromptEl) sysPromptEl.value = DEFAULT_SYSTEM_PROMPT_TEMPLATE;
    });
  }

  if (btnLoadDefaultMemprompt) {
    btnLoadDefaultMemprompt.addEventListener('click', () => {
      const memPromptEl = document.getElementById('form-memory-prompt');
      if (memPromptEl) memPromptEl.value = DEFAULT_MEMORY_PROMPT_TEMPLATE;
    });
  }

  if (btnLoadDefaultMempromptModal) {
    btnLoadDefaultMempromptModal.addEventListener('click', () => {
      const memPromptModalEl = document.getElementById('memory-prompt-textarea');
      if (memPromptModalEl) memPromptModalEl.value = DEFAULT_MEMORY_PROMPT_TEMPLATE;
    });
  }

  function renderGroupMemberChoices(selectedIds = []) {
    const selected = new Set(selectedIds);
    const available = LocalDB.getPersonas().sort((left, right) => left.name.localeCompare(right.name));
    groupMemberList.innerHTML = available.length
      ? available.map(persona => `
          <label class="group-member-option">
            <input type="checkbox" name="group-member" value="${escapeHtml(persona.id)}" ${selected.has(persona.id) ? 'checked' : ''}>
            <img src="${persona.avatarUrl || './uploads/default-avatar.svg'}" alt="" onerror="this.onerror=null; this.src='./uploads/default-avatar.svg';">
            <span>${escapeHtml(persona.name)}</span>
          </label>
        `).join('')
      : '<div style="padding: 16px; color: var(--text-muted);">Create at least two characters before making a group.</div>';
  }

  function openGroupModal(groupId = null) {
    const group = groupId ? LocalDB.getGroup(groupId) : null;
    document.getElementById('form-group-id').value = group?.id || '';
    document.getElementById('form-group-name').value = group?.name || '';
    groupModalTitle.innerHTML = `<i class="fa-solid fa-user-group"></i> ${group ? 'Manage Group Chat' : 'New Group Chat'}`;
    btnDeleteGroup.classList.toggle('hidden', !group);
    renderGroupMemberChoices(group?.memberIds || []);
    showModal(groupModal);
  }

  function confirmDeleteGroup(groupId) {
    const group = LocalDB.getGroup(groupId);
    if (!group) return;
    showConfirmDialog({
      title: 'Delete Group',
      message: `Permanently delete ${group.name}, its messages, and its group memory?`,
      confirmText: 'Delete Group',
      danger: true,
      onConfirm: async () => {
        LocalDB.deleteGroup(groupId);
        hideModal(groupModal);
        if (activeGroupId === groupId) {
          activeGroupId = null;
          clearPendingGroupReply();
          renderGroupCharacterTray(null);
          activeChatViewEl.classList.add('hidden');
          emptyStateEl.classList.remove('hidden');
        }
        await loadPersonas();
      }
    });
  }

  if (btnAddGroup) btnAddGroup.addEventListener('click', () => openGroupModal());
  if (btnCloseGroupModal) btnCloseGroupModal.addEventListener('click', () => hideModal(groupModal));
  if (btnCancelGroupModal) btnCancelGroupModal.addEventListener('click', () => hideModal(groupModal));
  if (btnDeleteGroup) {
    btnDeleteGroup.addEventListener('click', () => {
      const groupId = document.getElementById('form-group-id').value;
      if (groupId) confirmDeleteGroup(groupId);
    });
  }

  if (groupForm) {
    groupForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const id = document.getElementById('form-group-id').value || `group-${crypto.randomUUID()}`;
      const name = document.getElementById('form-group-name').value.trim();
      const memberIds = [...groupMemberList.querySelectorAll('input[name="group-member"]:checked')]
        .map(input => input.value);
      try {
        LocalDB.saveGroup({ id, name, memberIds });
        hideModal(groupModal);
        await loadPersonas();
        selectGroup(id, true);
      } catch (error) {
        showToast(error.message || String(error), 'error');
      }
    });
  }
  // Persona Modal (Add / Edit)
  if (btnAddPersona) {
    btnAddPersona.addEventListener('click', () => {
      personaForm.reset();
      document.getElementById('form-persona-id').value = '';
      const sysPromptEl = document.getElementById('form-system-prompt');
      const memPromptEl = document.getElementById('form-memory-prompt');
      const endInstEl = document.getElementById('form-end-instruction');
      if (sysPromptEl) sysPromptEl.value = '';
      if (memPromptEl) memPromptEl.value = '';
      if (endInstEl) endInstEl.value = '';
      formAvatarPreview.src = './uploads/default-avatar.svg';
      modalTitle.textContent = 'Add New Contact';
      btnDeletePersona.classList.add('hidden');
      btnExportPersonaModal.classList.add('hidden');
      showModal(personaModal);
    });
  }

  if (btnEditPersona) {
    btnEditPersona.addEventListener('click', () => {
      if (activeGroupId) {
        openGroupModal(activeGroupId);
        return;
      }
      if (!activePersonaId) return;
      const persona = LocalDB.getPersona(activePersonaId);
      if (!persona) return;

      document.getElementById('form-persona-id').value = persona.id;
      document.getElementById('form-name').value = persona.name;
      document.getElementById('form-description').value = persona.description || '';
      document.getElementById('form-first-message').value = persona.firstMessage || '';
      const sysPromptEl = document.getElementById('form-system-prompt');
      const memPromptEl = document.getElementById('form-memory-prompt');
      const endInstEl = document.getElementById('form-end-instruction');
      if (sysPromptEl) sysPromptEl.value = persona.systemPrompt || '';
      if (memPromptEl) memPromptEl.value = persona.memoryPrompt || '';
      if (endInstEl) endInstEl.value = persona.endInstruction || '';

      formAvatarPreview.src = persona.avatarUrl || './uploads/default-avatar.svg';
      formAvatarPreview.onerror = () => { formAvatarPreview.src = './uploads/default-avatar.svg'; };

      modalTitle.textContent = 'Edit Contact';
      btnDeletePersona.classList.remove('hidden');
      btnExportPersonaModal.classList.remove('hidden');
      showModal(personaModal);
    });
  }

  if (btnCloseModal) btnCloseModal.addEventListener('click', () => hideModal(personaModal));
  if (btnCancelModal) btnCancelModal.addEventListener('click', () => hideModal(personaModal));

  if (btnExportPersonaModal) {
    btnExportPersonaModal.addEventListener('click', () => {
      const personaId = document.getElementById('form-persona-id').value;
      if (personaId) exportChatJson(personaId);
    });
  }

  if (btnDeletePersona) {
    btnDeletePersona.addEventListener('click', () => {
      const personaId = document.getElementById('form-persona-id').value;
      if (!personaId) return;
      const persona = LocalDB.getPersona(personaId);
      showConfirmDialog({
        title: 'Delete Contact',
        message: `Are you sure you want to delete ${persona?.name || 'this contact'}?`,
        confirmText: 'Delete Contact',
        danger: true,
        onConfirm: () => {
          LocalDB.deletePersona(personaId);
          hideModal(personaModal);
          if (activePersonaId === personaId) {
            activePersonaId = null;
            activeChatViewEl.classList.add('hidden');
            emptyStateEl.classList.remove('hidden');
          }
          loadPersonas();
        }
      });
    });
  }

  if (formAvatarFile) {
    formAvatarFile.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (evt) => {
        openCropModal(evt.target.result);
      };
      reader.readAsDataURL(file);
    });
  }

  personaForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const idInput = document.getElementById('form-persona-id').value;
    const name = document.getElementById('form-name').value.trim();
    const description = document.getElementById('form-description').value.trim();
    const firstMessage = document.getElementById('form-first-message').value.trim();
    const sysPromptEl = document.getElementById('form-system-prompt');
    const memPromptEl = document.getElementById('form-memory-prompt');
    const endInstEl = document.getElementById('form-end-instruction');
    const systemPrompt = sysPromptEl ? sysPromptEl.value.trim() : '';
    const memoryPrompt = memPromptEl ? memPromptEl.value.trim() : '';
    const endInstruction = endInstEl ? endInstEl.value.trim() : '';
    const avatarSrc = formAvatarPreview.src;

    const personaId = idInput || `persona-${Date.now()}`;
    const personaData = {
      id: personaId,
      name,
      description,
      firstMessage,
      systemPrompt,
      memoryPrompt,
      endInstruction,
      avatarUrl: avatarSrc,
      createdAt: new Date().toISOString()
    };

    LocalDB.savePersona(personaData);
    hideModal(personaModal);
    await loadPersonas();
    selectPersona(personaId, true);
  });

  // Helper Escape HTML
  function escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function showGistUpdateBanner(updatedAt) {
    const existing = document.getElementById('gist-update-floating-banner');
    if (existing) existing.remove();

    const timeStr = updatedAt ? new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

    const banner = document.createElement('div');
    banner.id = 'gist-update-floating-banner';
    banner.style.cssText = `
      position: fixed;
      top: 60px;
      right: 20px;
      z-index: 9999;
      background: rgba(17, 27, 33, 0.94);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(83, 189, 235, 0.5);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      padding: 8px 14px;
      border-radius: 20px;
      display: flex;
      align-items: center;
      gap: 12px;
      font-size: 12.5px;
      color: #e9edef;
      font-family: inherit;
      cursor: pointer;
      animation: fadeInDown 0.3s ease;
    `;

    banner.innerHTML = `
      <div style="display: flex; align-items: center; gap: 8px;">
        <i class="fa-solid fa-cloud-arrow-down" style="color: #53bdeb; font-size: 14px;"></i>
        <span>Gist vault update available ${timeStr ? `(${timeStr})` : ''}</span>
      </div>
      <div style="display: flex; align-items: center; gap: 6px;">
        <button id="btn-banner-open-sync" style="background: #00a884; color: #ffffff; border: none; padding: 4px 10px; border-radius: 12px; font-size: 11.5px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 4px; transition: opacity 0.2s;">
          <i class="fa-solid fa-rotate"></i> Sync Menu
        </button>
        <button id="btn-banner-dismiss" style="background: none; border: none; color: #8696a0; cursor: pointer; padding: 2px 4px; font-size: 14px;" title="Dismiss notification">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </div>
    `;

    document.body.appendChild(banner);

    // Clicking anywhere on the banner opens Device Sync & QR menu AND removes banner
    banner.addEventListener('click', (e) => {
      const dismissBtn = banner.querySelector('#btn-banner-dismiss');
      if (dismissBtn && (dismissBtn.contains(e.target) || e.target === dismissBtn)) {
        return;
      }
      banner.remove();
      openSyncModal();
    });

    const btnDismiss = banner.querySelector('#btn-banner-dismiss');
    if (btnDismiss) {
      btnDismiss.addEventListener('click', (e) => {
        e.stopPropagation();
        hasGistUpdateAvailable = false;
        updateSyncStatusUI();
        banner.style.opacity = '0';
        banner.style.transition = 'opacity 0.25s ease';
        setTimeout(() => banner.remove(), 250);
      });
    }
  }

  async function checkAutoGistUpdateOnLaunch() {
    const { githubToken, gistId } = SyncEngine.getSyncSettings();
    if (!githubToken || !gistId) return;

    try {
      const checkRes = await SyncEngine.checkGistUpdate();
      if (checkRes.hasUpdate) {
        hasGistUpdateAvailable = true;
        updateSyncStatusUI();
        showGistUpdateBanner(checkRes.updatedAt);
      } else {
        hasGistUpdateAvailable = false;
        const banner = document.getElementById('gist-update-floating-banner');
        if (banner) banner.remove();
        updateSyncStatusUI();
      }
    } catch (err) {
      console.warn('[SYNC] Auto Gist check on launch failed:', err);
    }
  }

  // -------------------------------------------------------------
  // Initialization Kickoff
  // -------------------------------------------------------------
  async function init() {
    await LocalDB.init();
    restoreRetryBackupsOnLoad();
    const settings = LocalDB.getSettings();
    applyTheme(settings.theme || 'whatsapp-dark');
    loadSettingsIntoUI();
    loadPersonas();

    setTimeout(() => {
      checkAutoGistUpdateOnLaunch();
    }, 1000);
  }

  init();
});

document.addEventListener('click', (e) => {
  if (e.target.closest('.message-bubble.actions-open')) return;
  document.querySelectorAll('.message-bubble.actions-open').forEach(el => el.classList.remove('actions-open'));
});
