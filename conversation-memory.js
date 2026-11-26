(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ConversationMemory = factory();
})(globalThis, function () {
  const HEADINGS = {
    scene: 'CURRENT SCENE & LOCATION',
    relationship: 'RELATIONSHIP & EMOTIONAL DYNAMIC',
    plan: 'PENDING HOOKS & UNRESOLVED PLANS',
    fact: 'KEY NARRATIVE MILESTONES & ESTABLISHED FACTS'
  };
  const COMMON_WORDS = new Set('am an as at be by do go he if in is it me my no of on or so to up us we about after again also back been before being could does from going have here into just know like more most much need only over really right said should some still take tell than that them then there these they thing this those through time very want well were what when where which while will with would your'.split(' '));

  function readSections(memory) {
    const sections = [];
    let section = { heading: '', kind: 'archive', lines: [] };
    for (const line of String(memory || '').split(/\r?\n/)) {
      const heading = line.match(/^\s*(?:#{1,6}\s+)?\[([^\]]+)\]\s*$/)?.[1]
        || line.match(/^\s*#{1,6}\s+(.+?)\s*$/)?.[1];
      if (heading) {
        if (section.lines.some(line => line.trim()) || section.heading) sections.push(section);
        const kind = Object.keys(HEADINGS).find(key => HEADINGS[key] === heading.toUpperCase());
        section = { heading: line, kind: kind || 'archive', lines: [] };
      } else {
        section.lines.push(line);
      }
    }
    if (section.lines.some(line => line.trim()) || section.heading) sections.push(section);
    return sections;
  }

  function words(text) {
    return new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [])
      .filter(word => !COMMON_WORDS.has(word)));
  }

  function entryText(line) {
    return line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
  }

  function isPlanHeading(heading) {
    return /\b(?:pending|open plans|unresolved|next beats)\b/i.test(heading);
  }

  function select(memory, query, maxChars, forSummary = false) {
    if (!memory || maxChars < 20) return '';
    const queryWords = words(query);
    const selected = [];
    const candidates = [];
    const add = (kind, text) => {
      if (text && selected.join('\n').length + kind.length + text.length + 3 <= maxChars) {
        selected.push(kind + ': ' + text);
      }
    };
    const sections = readSections(memory);
    const canonicalScene = sections.some(section => section.kind === 'scene');
    for (const { kind, heading, lines } of sections) {
      const legacyScene = kind === 'archive' && /^#+\s*(?:\d+\.\s*)?current scene\b/i.test(heading);
      if (kind === 'scene' || kind === 'relationship' || legacyScene) {
        if (legacyScene && canonicalScene) continue;
        const label = kind === 'relationship' ? 'Relationship' : 'Current scene';
        const text = lines.join(' ').trim();
        const limit = Math.floor(maxChars / 4);
        add(label, text.length > limit ? text.slice(0, limit - 1).replace(/\s+\S*$/, '') + '…' : text);
        continue;
      }
      for (const line of lines) {
        const text = entryText(line);
        if (!text) continue;
        const title = heading.replace(/^#+\s*/, '');
        const terms = words(text + ' ' + (kind === 'archive' ? title : ''));
        const score = [...queryWords].reduce((sum, word) => sum + (terms.has(word) ? 1 : 0), 0);
        const entryKind = isPlanHeading(heading) ? 'plan' : kind;
        if (score || (forSummary && entryKind === 'plan')) candidates.push({ kind: entryKind, text, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score || Number(b.kind === 'plan') - Number(a.kind === 'plan'));
    const seen = new Set();
    for (const { kind, text } of candidates) {
      if (seen.size >= 8) break;
      if (seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      add(kind === 'plan' ? 'Open plan' : 'Past detail', text.length > 450 ? text.slice(0, 449) + '…' : text);
    }
    return selected.join('\n');
  }

  function entryId(kind, text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return kind + '-' + (hash >>> 0).toString(36);
  }

  function editableEntries(sections, transcript) {
    const query = words(transcript);
    const entries = [];
    for (const { kind, heading, lines } of sections) {
      const customPlans = kind === 'archive' && isPlanHeading(heading);
      if (!['plan', 'fact'].includes(kind) && !customPlans) continue;
      for (const line of lines) {
        const text = entryText(line);
        if (!text || /^(?:none(?: recorded)?|n\/a)\.?$/i.test(text)) continue;
        const entryKind = customPlans ? 'plan' : kind;
        const terms = words(text);
        const score = [...terms].reduce((sum, word) => sum + Number(query.has(word)), 0);
        if (entryKind === 'plan' || score) entries.push({ id: entryId(entryKind, text), kind: entryKind, text, score });
      }
    }
    entries.sort((a, b) => Number(b.kind === 'plan') - Number(a.kind === 'plan') || b.score - a.score);
    let chars = 0;
    return entries.filter(entry => {
      if (chars + entry.text.length > 8000) return false;
      chars += entry.text.length;
      return true;
    }).map(({ id, kind, text }) => ({ id, kind, text }));
  }

  function buildSummaryInput(memory, transcript) {
    return {
      background: select(memory, transcript, 3500, true),
      entries: editableEntries(readSections(memory), transcript)
    };
  }

  function applyDelta(memory, output, entries) {
    let delta;
    try {
      delta = JSON.parse(output.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''));
    } catch {
      return null;
    }
    const validText = value => typeof value === 'string' && value.trim() && value.length <= 600 && !/[\r\n]/.test(value);
    if (!delta || Object.keys(delta).length !== 4
      || !(delta.scene === null || validText(delta.scene))
      || !(delta.relationship === null || validText(delta.relationship))
      || !Array.isArray(delta.upsert) || !Array.isArray(delta.remove)
      || delta.upsert.length + delta.remove.length > 24) return null;

    const editable = new Map(entries.map(entry => [entry.id, entry.kind]));
    const changes = new Map();
    for (const id of delta.remove) {
      if (!editable.has(id) || changes.has(id)) return null;
      changes.set(id, '');
    }
    const additions = { plan: [], fact: [] };
    for (const item of delta.upsert) {
      if (!item || typeof item !== 'object' || !validText(item.text)) return null;
      if ('id' in item) {
        if (!editable.has(item.id) || changes.has(item.id)) return null;
        changes.set(item.id, item.text.trim());
      } else {
        if (!Object.hasOwn(additions, item.kind)) return null;
        additions[item.kind].push(item.text.trim());
      }
    }
    if (delta.scene === null && delta.relationship === null && !changes.size
      && !additions.plan.length && !additions.fact.length) return memory || '';

    const sections = readSections(memory);
    for (const section of sections) {
      const customPlans = section.kind === 'archive' && isPlanHeading(section.heading);
      if (customPlans || section.kind === 'plan' || section.kind === 'fact') {
        const kind = customPlans ? 'plan' : section.kind;
        section.lines = section.lines.flatMap(line => {
          const id = entryId(kind, entryText(line));
          if (!changes.has(id)) return [line];
          return changes.get(id) ? ['- ' + changes.get(id)] : [];
        });
      }
    }

    for (const kind of Object.keys(HEADINGS)) {
      const value = delta[kind];
      const newLines = additions[kind] || [];
      if (!value && !newLines.length) continue;
      let section = sections.find(section => section.kind === kind);
      if (!section) {
        section = { kind, heading: '### [' + HEADINGS[kind] + ']', lines: [] };
        sections.push(section);
      }
      if (value) section.lines = [value.trim()];
      const seen = new Set(sections.filter(section => section.kind === kind).flatMap(section => section.lines.map(line => entryText(line).toLowerCase())));
      for (const text of newLines) {
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        section.lines.push('- ' + text);
      }
    }

    return sections.map(section => [section.heading, section.lines.join('\n').trim()].filter(Boolean).join('\n'))
      .filter(Boolean).join('\n\n');
  }

  function syncStart(persona, messages) {
    const id = persona?.lastMemorySyncMessageId;
    if (id && messages.at(-1)?.id === id) return messages.length;
    if (id) {
      const index = messages.findLastIndex(message => message.id === id);
      if (index >= 0) return index + 1;
    }
    const snapshot = messages.findLastIndex(message => Object.hasOwn(message, 'memorySnapshot'));
    if (snapshot >= 0) return snapshot + 1;
    const legacyCount = persona?.lastSyncedMessageCount || 0;
    return !id && Number.isInteger(legacyCount) && legacyCount >= 0 && legacyCount <= messages.length ? legacyCount : 0;
  }

  return { select, buildSummaryInput, applyDelta, syncStart };
});
