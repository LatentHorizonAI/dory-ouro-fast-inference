'use strict';

// Keeps a reply going when its MCP server is down or slow.
//   1. Use the server chosen in MCP settings.
//   2. If it fails or takes too long, use the MCP node on this computer (the
//      saved "local" profile) for this reply, and say so.
//   3. If that fails too, carry on without MCP, and say so.
// The saved choice never changes, so a later reply uses it again as soon as it
// works. A choice made in another window counts from the next reply on.
// A call that may have run is never sent again from here.
const path = require('node:path'), os = require('node:os'), fs = require('node:fs/promises');
const { createSettings } = require('./mcp-settings.cjs');
const { connect } = require('./mcp-client.cjs');

const MARK = '> \u26a0 MCP: ';
const NOTICES = new RegExp('^' + MARK + '[^\\n]*(?:\\n+|$)', 'gm');
// The page keeps notices apart from the reply text. Chats saved by its first
// version have them in the text, and the model would start copying them.
const withoutNotices = text => text.includes(MARK) ? text.replace(NOTICES, '').trim() : text;

const messageOf = error => String(error?.message || '');
const sessionEnded = error => /^MCP session expired/.test(messageOf(error));
const loginRejected = error => /^MCP HTTP error 40[13]\b/.test(messageOf(error));
const timedOut = error => /^MCP request timed out/.test(messageOf(error));
// Anything else, such as a tool's own error or a call that is not allowed, is an
// answer from a working server.
const connectionLost = error => /^(MCP (connection failed|request timed out|stream ended|session expired|client is closed|HTTP error (40[148]|410|421|429|5\d\d))|Invalid MCP session|Unsupported MCP response format|Malformed MCP JSON)/.test(messageOf(error));
// The server did not take the call.
const turnedAway = error => /^MCP HTTP error (401|404|410|421|429)\b/.test(messageOf(error));
// The server has answered, but not with what became of the call.
const unclear = error => /^(MCP response is too|Too many SSE|Invalid SSE event ID|Invalid MCP response|Unexpected MCP response ID)/.test(messageOf(error)) ||
  (/^MCP (JSON-RPC|tool) error: /.test(messageOf(error)) && lostBehind(messageOf(error).replace(/^MCP .*?: /, '')));
// It says itself that it lost what stands behind it, such as another server. "Invalid params: timeout must be a number"
// does not say that, and what could not be reached did nothing.
const LOST = /\btim(e|ed|ing)[ -]?out\b|\bconnection (was )?(closed|lost|reset)\b|\bdisconnect|\bsocket hang up\b|\bECONNRESET\b|\bfetch failed\b|\bbad gateway\b/i;
const NOT_REACHED = /\bconnect to (host|address|port|server)\b|\bconnect(ion)? (ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|attempt|refused)\b|\bconnect ?time-?out|\b(could not|couldn['\u2019]t|cannot|can['\u2019]t|failed to|unable to) (connect|reach|establish)\b/i;
function lostBehind(text) {
  const found = LOST.exec(text);
  return Boolean(found) && !NOT_REACHED.test(text) && !/\b(invalid|unknown|unexpected|unrecogni[sz]ed|missing) (param|arg|input|key|field|option|propert|value)|\bvalidation\b/i.test(text.slice(0, found.index)) &&
    !/^\W*(\w+\W+)?((must|should|cannot|can['\u2019]t|has to|needs to) be|is (not|too|invalid|out of)|out of range|too (large|long|small|high|low))\b/i.test(text.slice(found.index + found[0].length));
}
const readOnly = tool => tool?.annotations?.readOnlyHint === true;
// An address on this computer or in the home network.
const NEAR = /^https?:\/\/(localhost[:/]|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i;

// Understands the errors of the MCP client and the texts of the settings page.
function reason(text) {
  const http = /(?:^MCP HTTP error |\(HTTP )(\d{3})\b/.exec(text)?.[1];
  if (http === '401' || http === '403') return 'it refused the saved login, HTTP ' + http;
  if (http) return 'HTTP ' + http;
  if (/^MCP session expired/.test(text)) return 'it ended the session';
  if (/timed out/.test(text)) return 'it timed out';
  if (/^MCP (connection failed|stream ended)/.test(text)) return 'no connection';
  if (/^Configure the MCP server/.test(text)) return 'no server is set up';
  if (/settings/i.test(text)) return 'its saved login could not be read';
  return 'unexpected answer';
}

// Resolves to undefined after ms. Rejects only when the user presses Stop.
function within(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const end = done => value => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      done(value);
    };
    const stop = end(() => reject(signal.reason));
    const timer = setTimeout(end(() => resolve()), Math.max(0, ms));
    signal?.addEventListener('abort', stop, { once: true });
    promise.then(end(resolve), end(reject));
  });
}
// The first result with a connection, or undefined if none of them has one.
function firstConnected(attempts) {
  return new Promise(resolve => {
    let left = attempts.length;
    for (const attempt of attempts) attempt.then(result => {
      if (result.remote) resolve(result);
      else if (--left === 0) resolve();
    });
  });
}

// A reply waits helperMs before the local node starts too, waitMs before it
// takes the local node, and giveUpMs before it goes on without any server.
// A failure is remembered for recentMs. With no server left in the middle of a
// reply, calls fail at once for retryMs and then look for a server again.
// root is the folder with the saved profiles. Without it nothing stands in.
function createFailover({
  settings, root,
  profile = folder => createSettings(path.join(root, folder), { enabled: false }),
  helperMs = 2500, waitMs = 6000, giveUpMs = 10000, recentMs = 120000, retryMs = 30000,
  keepMs = 300000, maxAgeMs = 1800000, near = url => NEAR.test(url)
}) {
  const LOCAL = 'preset-local', READ_ONLY = 'preset-read';
  const now = () => performance.now(), shelf = new Map(), addresses = new Map();
  let pending = null;

  // The last failure of the chosen server, by the fingerprint of its profile,
  // so that saving another server or login starts afresh.
  // told: an earlier reply has already reported it.
  const failures = new Map();
  const failed = (key, why) => failures.set(key, { at: Date.now(), why, told: failures.get(key)?.told });

  // Changes whenever a profile is saved. '' means there is no such file.
  async function fingerprint(folder) {
    const s = root && await fs.stat(path.join(root, folder, 'mcp-settings.json'), { bigint: true }).catch(() => null);
    return s ? [s.dev, s.ino, s.size, s.mtimeNs].join('/') : '';
  }
  // Reading a profile starts a Windows decryption, so its address is remembered.
  const address = p => ({ name: p?.name || '', url: p?.url || '' });
  async function read(folder, source, signal) {
    const key = await fingerprint(folder), p = await source.get(signal);
    if (key) addresses.set(folder, { key, ...address(p) });
    return p;
  }
  async function addressOf(folder, source, signal) {
    const known = addresses.get(folder);
    return known && known.key === await fingerprint(folder) ? known : address(await read(folder, source, signal));
  }
  // What notices call the chosen server.
  const chosenServer = () => near(addresses.get('')?.url || '') ? 'chosen server' : 'cloud server';

  // An idle session waits a few minutes for the next reply, so a slow line does
  // not cost a new connection for every message.
  const dismiss = session => { Promise.resolve().then(() => session.remote.close()).catch(() => {}); };
  function shelve(session) {
    if (!session.key || now() - session.opened > maxAgeMs) return dismiss(session);
    take(session.slot);
    session.kept = true;
    session.timer = setTimeout(() => take(session.slot), keepMs);
    session.timer.unref();
    shelf.set(session.slot, session);
  }
  // Returns the waiting session if its profile is unchanged, and ends any other.
  function take(slot, key) {
    const session = shelf.get(slot);
    if (!session) return null;
    shelf.delete(slot);
    clearTimeout(session.timer);
    if (key && session.key === key && now() - session.opened <= maxAgeMs) return session;
    dismiss(session);
    return null;
  }

  async function connectTo(p, slot, key, signal) {
    const client = await connect(p, signal);
    return { slot, key, opened: now(), remote: { ...client, name: p.name, url: p.url } };
  }
  // Connecting here, not through settings.open, keeps the settings window
  // usable while a slow server is still being tried in the background.
  async function openChosen(key, signal) {
    if (!settings.get) return { slot: 'chosen', key: '', opened: now(), remote: await settings.open(signal) };
    const p = await read('', settings, signal);
    if (!p) throw Error('Configure the MCP server first.');
    return connectTo(p, 'chosen', key, signal);
  }
  // Goes on after a reply stops waiting. If it works after all, the session is
  // ready for the next reply. The result is a session or { error }.
  function start(key) {
    const attempt = { key, wanted: true, session: null, at: now() };
    attempt.result = (async () => {
      try {
        attempt.session = await openChosen(key, AbortSignal.timeout(45000));
        failures.delete(key);
        if (!attempt.wanted) shelve(attempt.session);
        return attempt.session;
      } catch (error) {
        // A newer attempt may have worked meanwhile.
        if (pending === attempt) failed(key, reason(messageOf(error)));
        return { error };
      } finally {
        if (pending === attempt) pending = null;
      }
    })();
    return pending = attempt;
  }
  // The local node may stand in unless it is the server that just failed, or
  // the read-only profile is chosen: that choice is a limit, not a preference.
  // The result is a session, { refused } or { error }.
  async function standIn() {
    try {
      const key = await fingerprint(LOCAL);
      if (!key || !settings.get) return { refused: 'absent' };
      const signal = AbortSignal.timeout(15000), kept = take('local', key);
      const [chosen, limited, p] = await Promise.all([
        addressOf('', settings, signal), addressOf(READ_ONLY, profile(READ_ONLY), signal),
        kept ? kept.remote : profile(LOCAL).get(signal)
      ]).catch(error => { if (kept) shelve(kept); throw error; });
      const refused = !p ? 'absent' : !chosen.url ? 'unset' : chosen.url === p.url ? 'chosen' : chosen.url === limited.url ? 'limited' : '';
      if (refused && kept) shelve(kept);
      return refused ? { refused } : kept || await connectTo(p, 'local', key, signal);
    } catch (error) { return { error }; }
  }

  // Finds a server: { key, session, why, trying, backup }. session is null if
  // none answered. trying: the chosen server failed a short time ago and has
  // not answered yet this time. localFirst: it has just dropped out.
  async function best({ signal, write, fresh = false, localFirst = false }) {
    const key = await fingerprint(''), began = now(), before = failures.get(key);
    const kept = !fresh && take('chosen', key);
    if (kept) return { key, session: kept };
    // Shortly after a failure the local node starts at once, while the chosen
    // server is tried again in the background.
    const recent = !localFirst && Boolean(before && Date.now() - before.at < recentMs);
    let attempt = null, helper = null, used = null, result;
    const chosen = ms => within(attempt.result, began + ms - now(), signal);
    try {
      write({ state: 'tool', detail: localFirst ? 'Reconnecting to MCP' : 'Connecting to MCP' });
      if (localFirst) {
        helper = standIn();
        const node = await within(helper, giveUpMs, signal);
        if (node?.remote) return { key, session: used = node };
      }
      // An older attempt may wait for an answer that got lost.
      attempt = pending && !pending.wanted && pending.key === key && now() - pending.at < waitMs ? pending : start(key);
      attempt.wanted = true;
      if (!recent && !localFirst) {
        result = await chosen(helperMs);
        // One second try for a brief fault.
        if (result?.error && connectionLost(result.error) && !loginRejected(result.error)) {
          attempt = start(key);
          result = await chosen(helperMs);
        }
        if (!result?.remote) helper = standIn();
        if (!result) result = await chosen(waitMs);
        if (result?.remote) return { key, session: used = result };
        write({ state: 'tool', detail: 'MCP server not answering. Trying the local node' });
      }
      helper ||= standIn();
      // After this computer has slept, the time is up before anyone was asked.
      const any = firstConnected([attempt.result, helper]), end = Math.max((localFirst ? now() : began) + giveUpMs, now() + helperMs);
      used = await within(any, recent ? helperMs : end - now(), signal) || null;
      // Only the local node is worth a longer wait after a recent failure.
      if (!used && !await within(helper, 0)) used = await within(any, end - now(), signal) || null;
      const last = await within(attempt.result, 0), backup = await within(helper, 0);
      const why = last?.error ? reason(messageOf(last.error)) : recent ? before.why :
        'no answer in ' + Math.max(1, Math.round((now() - began) / 1000)) + ' s';
      if (used?.slot !== 'chosen') failed(key, why);
      return { key, session: used, why, trying: recent && !last?.error, backup };
    } finally {
      // Whatever was not used waits for the next reply.
      if (attempt) {
        attempt.wanted = Boolean(used) && used === attempt.session;
        if (!attempt.wanted && attempt.session) shelve(attempt.session);
      }
      helper?.then(x => { if (x.remote && x !== used) shelve(x); });
    }
  }

  // Returns { remote, prompt }. remote works like the result of settings.open,
  // and is null if no server answered: a server being down is never an error.
  // remote.tools is another array after a new connection. prompt tells the model
  // what happened. expectUrl is the address the page shows for the chosen server.
  // If another window has chosen another one since, the reply uses that and says so.
  async function open({ signal, write = () => {}, computer = false, expectUrl } = {}) {
    let current = null, down = false, retryAt = 0, stopped = false, prompt = '', misses = 0; // misses: calls in a row without an answer
    const origin = new WeakMap(); // the server that each list of tools came from
    const remote = { name: '', url: '', tools: [], call, ready, close };
    const use = session => {
      current = session;
      const { name, url, tools } = session.remote;
      origin.set(tools, url);
      Object.assign(remote, { name, url, tools });
    };
    // The page shows a notice above the reply, not in it.
    const say = text => write({ text, notice: true });
    const rest = computer ? 'Carrying on with the tools on this computer.' : 'Carrying on without MCP.';
    // A stand-in is not reported as the page's server: the choice is unchanged.
    const report = () => {
      if (current.slot === 'chosen') write({ mcpServer: { name: remote.name, url: remote.url, toolCount: remote.tools.length } });
    };
    try {
      const { key, session, why, trying, backup } = await best({ signal, write });
      if (session) use(session);
      if (expectUrl !== undefined && settings.get) {
        const { name, url } = await within(addressOf('', settings, signal), helperMs, signal).catch(() => null) || { url: expectUrl };
        if (url !== expectUrl) {
          write({ mcpServer: { name, url } });
          if (url) say(MARK + 'another server has been chosen since this page was opened: ' + name + '.\n\n');
        }
      }
      const failure = failures.get(key) || {}, again = failure.told;
      if (current?.slot === 'chosen') report();
      else if (current) {
        const { name, tools } = remote;
        failure.told = true;
        say(MARK + (!again ? 'the ' + chosenServer() + ' failed (' + why + '). Using the local node instead: ' + name + ', ' + tools.length + ' tools.'
          : trying ? 'still on the local node, ' + name + '. The ' + chosenServer() + ' failed a moment ago (' + why + ') and is being tried again.'
          : 'the ' + chosenServer() + ' is still failing (' + why + '). Using the local node again: ' + name + '.') + '\n\n');
        prompt = 'MCP note: the ' + chosenServer() + ' failed for this reply (' + why + ') and the user has already been told. ' +
          'You are connected to the MCP node on this computer instead, "' + name + '". Some of its tools run here; others are passed on to the cloud and can fail. ' +
          'If one fails, say so briefly and carry on with what works.';
      } else {
        say(MARK + (backup?.refused === 'unset' ? 'no server is set up. '
          : 'the ' + (backup?.refused === 'chosen' ? 'local node' : chosenServer()) + ' failed (' + why + ')' +
            (backup?.refused ? '. ' : ' and the local node could not be used. ')) + rest + '\n\n');
        prompt = 'MCP note: no MCP server could be reached for this reply (' + why + ') and the user has already been told. ' +
          'Never claim an MCP result. Carry on with your other tools and answer what you can.';
      }
    } catch (error) {
      if (current) shelve(current);
      throw error;
    }

    // For the reply loop. mayRepeat: the model may ask for the same call again.
    // mayHaveRun: it changes something and its answer was lost, so the same call
    // right after it would perhaps do it twice.
    const mayRepeat = text => Object.assign(Error(text), { mayRepeat: true });
    const mayHaveRun = text => Object.assign(Error(text), { mayHaveRun: true });
    const none = 'No MCP server is connected. Carry on without it.', inUse = () => 'The MCP server in use is now "' + remote.name + '".';
    // Looks for a server in the middle of a reply.
    async function replace(localFirst, callSignal, look = true) {
      down = true;
      const next = look ? await best({ signal: callSignal, write, fresh: true, localFirst }) : {};
      if (next.session) {
        use(next.session);
        down = false;
        report();
      } else retryAt = now() + retryMs;
      return next;
    }
    // After every server was lost, looks for one again from time to time.
    async function revive(callSignal) {
      if (!down) return;
      if (now() < retryAt) throw Error(none);
      await replace(true, callSignal);
      if (down) throw mayRepeat(none);
      misses = 0; // otherwise the next call without an answer would end it at once
      say('\n\n' + MARK + 'working again, on the ' + (current.slot === 'local' ? 'local node: ' + remote.name : chosenServer()) + '.\n\n');
    }
    // For a request that is answered from the list of tools, which would otherwise
    // describe a server that is gone.
    async function ready(callSignal = signal, listed = remote.tools) {
      await revive(callSignal);
      if (remote.tools !== listed) throw mayRepeat(inUse() + ' It has its own list of tools, so ask again.');
    }
    // listed is the list of tools that the model chose from.
    async function call(name, args, callSignal = signal, listed = remote.tools) {
      const asked = listed.find(t => t.name === name), from = origin.get(listed) ?? remote.url;
      const find = () => remote.tools.find(t => t.name === name);
      const alike = tool => Boolean(asked?.description) && tool.description === asked.description;
      for (;;) {
        await revive(callSignal);
        // On another server the same name can be another tool, and the same tool can
        // change another computer. So only a call that changes nothing goes there
        // by itself. The model decides about the others.
        const tool = find(), moved = remote.url !== from;
        if (remote.tools !== listed && !(moved ? tool && alike(tool) && readOnly(asked) && readOnly(tool) : tool)) {
          throw mayRepeat('This call did not run. ' + inUse() + (!tool ? ' It has no tool with this name.'
            : alike(tool) ? ' Call the tool again to run it there.' : ' Its tool with this name is a different one, so check it first.'));
        }
        const session = current;
        try {
          const result = await session.remote.call(name, args, callSignal);
          session.kept = false;
          session.worked = true;
          misses = 0;
          // One of the two clients hands on an error of the protocol as a result.
          session.doubt = result?.rpcError === true;
          // A gateway can also report a lost answer as the result of the tool. A long text is what the tool itself says.
          const said = (session.doubt || result?.isError === true) && !readOnly(asked) && Array.isArray(result.content) && result.content.map(c => c?.text ?? '').join('\n');
          if (said && said.length <= 500) {
            const error = Error('MCP ' + (session.doubt ? 'JSON-RPC' : 'tool') + ' error: ' + said);
            if (unclear(error)) throw error;
          }
          return moved && Array.isArray(result?.content) ? { ...result, content: [...result.content, { type: 'text', text: inUse() }] } : result;
        } catch (error) {
          if (callSignal?.aborted) { stopped = true; throw error; }
          // A server that has forgotten a session refuses its calls unrun. Some say
          // 400 then, so a session that has worked before is renewed after a 400.
          const refused = /^MCP HTTP error 400\b/.test(messageOf(error)), ended = sessionEnded(error) || (refused && session.kept);
          if (!ended && !(refused && session.worked) && !connectionLost(error)) {
            session.doubt = !/^MCP tool error: /.test(messageOf(error));
            misses = 0;
            throw unclear(error) && !readOnly(asked) ? mayHaveRun('The answer of the MCP server could not be used (' + messageOf(error).replace(/\.$/, '') + '). This call may have run, so check before doing it again.') : error;
          }
          // A session kept from the last reply may simply be forgotten by now. The call goes out again at once.
          if (!ended || !session.kept) misses++;
          const unrun = ended || error.notSent === true, denied = turnedAway(error), late = timedOut(error), why = reason(messageOf(error));
          dismiss(session);
          // The first of these errors comes from a server that is up, or may only be slow.
          const local = session.slot === 'local', localFirst = local || misses > 1 || !(ended || refused || late || /^Invalid MCP session/.test(messageOf(error)));
          // Servers that connect but answer no call are given up after four in a row.
          const next = await replace(localFirst, callSignal, misses < 4);
          const lost = 'the ' + (local || next.backup?.refused === 'chosen' ? 'local node' : chosenServer());
          if (down) say('\n\n' + MARK + lost + ' dropped out (' + why + ') and nothing else answered. ' + rest + '\n\n');
          else if (current.slot !== session.slot) {
            if (current.slot === 'local') {
              failed(session.key, why);
              failures.get(session.key).told = true;
              // The next reply can then return to the cloud at once.
              if (localFirst && !pending) start(next.key).wanted = false;
            }
            say('\n\n' + MARK + lost + ' dropped out (' + why + '). ' + (current.slot === 'local'
              ? 'Switched to the local node: ' + remote.name : 'Back on the ' + chosenServer()) + '.\n\n');
          }
          if (unrun && !down) continue;
          const text = down ? 'The MCP connection was lost and no other server answered. This call ' + (unrun || denied || refused ? 'did not run.' : 'may have run.')
            : (refused ? 'The MCP server refused this call, HTTP 400. The connection has been renewed, so it can be tried once more.'
              : denied ? 'The MCP server refused this call (' + why + '), so it did not run.'
              : 'The MCP server ' + (late ? 'did not answer this call in time. ' : 'dropped out during this call. ') +
                (readOnly(asked) ? 'Its answer is lost. Call it again if you still need it.'
                  : (late ? 'It may still be running there' : 'It may or may not have run') + ', so check before doing it again.')) +
              (remote.url !== from ? ' ' + inUse() : '');
          // The loop then skips the same call, unless it changes nothing.
          throw unrun || denied || refused || readOnly(asked) ? mayRepeat(text) : mayHaveRun(text);
        }
      }
    }
    async function close() {
      // The next reply gets a new session if this one ended in an odd error.
      if (!down) (stopped || current.doubt ? dismiss : shelve)(current);
      down = true;
      retryAt = Infinity;
    }
    return { remote: current && remote, prompt };
  }

  // For the MCP settings routes. saved is what the page needs before it sends a
  // message, so it does not wait for any server.
  async function saved(signal) {
    const p = await read('', settings, signal);
    return { configured: Boolean(p), ...address(p) };
  }
  // A check by the page also tells the next reply where to start. After a failed
  // "can you see MCP?" the answer can add that the local node works.
  async function checked(action, data, signal) {
    if (!data?.configured || data.draft) return data;
    const key = await fingerprint(''), error = data.connectionError || '', before = failures.get(key);
    if (data.connected) {
      // The page may be given an older result, which says nothing about a later failure.
      if (!(before && Date.parse(data.checkedAt) < before.at)) failures.delete(key);
    } else {
      if (error && !/^Settings changed/.test(error)) failed(key, reason(error));
      if (action === 'test') {
        data.localNode = await localNode(signal);
        // The page then says that replies use the local node, so a session kept from before the failure ends.
        if (data.localNode) take('chosen');
      }
    }
    return data;
  }
  async function localNode(signal) {
    take('local'); // an idle session would not show that the node has stopped
    const helper = standIn();
    helper.then(x => { if (x.remote) shelve(x); });
    const node = await within(helper, waitMs, signal);
    return node?.remote ? { name: node.remote.name, toolCount: node.remote.tools.length } : null;
  }
  return { open, saved, checked, localNode };
}

// One failover per settings store, so that sessions carry over between replies.
const shared = new WeakMap();
function failoverFor(settings, options) {
  if (!shared.has(settings)) shared.set(settings, createFailover({ settings, ...options }));
  return shared.get(settings);
}

// The local node stands in only for the app's own settings, which are in this
// folder. A test or a script with other settings never reaches the real node.
function withStandIn(settings) {
  failoverFor(settings, { root: path.join(os.homedir(), '.dory-gui-ai-framework') });
  return settings;
}

// ---- For the reply loops: a change whose answer got lost ----
// It is not sent again before the model has looked whether it worked.
const set = text => new Set(text.split(' '));
// get_order only looks, get_or_create does not.
const FIRST = set('get read list search find show check fetch query describe view count'), BUT = set('and or then replace delete remove clear create update write send');
const LOOKS = set('get read list search find show check fetch query describe view count status inbox history result results info help brief catalog capabilities tools usage preview poll wait observe windows time latest code codes logs');
const ACTS = set('accept add allow and append apply approve archive assign attach ban block book buy cancel change charge clear click close commit confirm connect copy create delete deny deploy detach disable disconnect dismiss drop edit empty enable eval exec execute forward generate grant import insert install invite join kill launch leave make mark merge modify move open or order pause pay post press publish purge push put reboot redeem refund register reject remove rename renew replace reply reset restart restore resume revoke rollback rotate run save schedule send set share sign start stop submit subscribe sync toggle transfer trigger type unblock undo uninstall unlock unsubscribe update upgrade upload use vote withdraw write');
function soundsLikeLooking(text) {
  const words = String(text ?? '').replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  return FIRST.has(words[0]) ? !words.some(w => BUT.has(w)) : words.some(w => LOOKS.has(w)) && !words.some(w => ACTS.has(w));
}
// A gateway runs another tool, and then that one counts, or it only lists tools.
const GATEWAY = /(?:^|_)(?:sg_mcp|overlord|backend_call|sg_device_call)$/;
function behind(name, args) {
  if (!GATEWAY.test(name)) return { name, args };
  const how = args?.action ?? args?.mode ?? 'call', tool = args?.tool ?? args?.name;
  return how === 'call' && typeof tool === 'string' ? behind(tool, args.arguments ?? args.args) : { name: String(how), lists: true };
}
// What a command does is judged by the module for autonomous work, where the app has it.
let commands = null;
try { commands = require('./autonomy.cjs'); } catch {}
const SHELL = /(?:^|[_.])(?:cli|exec|shell|bash|cmd|terminal|powershell)(?:$|[_.])/i;
// curl -sXPOST, curl -sd '{}' and wget --post-data are easy to miss.
const POSTS = /\bcurl(?:\.exe)?\b[^|;&\n]*\s-(?:[a-zA-Z]*X\s?["']?(?!(?:GET|HEAD)\b)\w|[a-zA-Z]*[dFT](?![a-zA-Z])|d\S)|\bwget\b[^|;&\n]*\s--(?:post|method|body)/;
// True for a call that may be made twice. tools is the list of the server.
function changesNothing({ kind, name, args }, tools = []) {
  if (kind === 'discovery') return true;
  const call = behind(name, args), says = kind === 'local' ? undefined : tools.find(t => t.name === call.name)?.annotations?.readOnlyHint;
  if (says === true) return true;
  const { command = Array.isArray(call.args?.commands) ? call.args.commands.join('\n') : undefined, calls, action } = call.args ?? {};
  if (typeof command === 'string' && SHELL.test(call.name)) return Boolean(commands?.changes) && !commands.changes({ name: call.name, args: { command } }) && !POSTS.test(command);
  if (Array.isArray(calls)) return calls.length > 0 && calls.every(c => changesNothing({ name: c?.tool ?? c?.name, args: c?.arguments ?? c?.args }, tools));
  // A tool that says it changes something is believed, whatever its name is, unless its action only looks.
  return typeof action === 'string' ? soundsLikeLooking(action) : says !== false && soundsLikeLooking(call.name);
}
// These answer as well, but not with what became of a change.
const BESIDE = /^(?:get_time|current_time|time_header|time|calculat\w*|search_previous_chats)$|(?:^|_)(?:tools?|catalog|capabilities)(?:_|$)/i, MANUAL = /^(?:help|describe|capabilities|tools|schema|usage)$/i;
// "There is no such note" is what a look finds when nothing was written. A tool, server or command that is not there shows nothing.
function foundNothing(result, own) {
  // findstr and grep find nothing without a word and end with 1.
  if (result?.exitCode === 1 && !result.timedOut && !result.stderr) return true;
  const said = [result?.error, result?.stderr, ...(Array.isArray(result?.content) ? result.content.map(c => c?.text) : [])].filter(text => typeof text === 'string').join('\n')
    .replace(/[^\s"'`]*[\\/][^\s"'`]*|[\w-]+\.[a-z]\w{0,4}\b/gi, ' '); // paths and file names can contain any word
  return /\bno such\b|\bthere (?:is|are|was|were) no\b|\bnot found\b|\bnothing found\b|\bno (?:match|matches|results)\b|\bdo(?:es)?(?: not|n['\u2019]t) exist\b|\b(?:cannot|can['\u2019]t|could not|couldn['\u2019]t) find\b|\bENOENT\b/i.test(said) &&
    // This app's own tools also list what is in the folder, where any name can stand.
    !(own ? /\bcommand not found\b/i : /\bcommand not found\b|\b(?:tool|method|server|host|session|HTTP|connect\w*)\b|(?:^|\b(?:status|code|error)\W{0,3})[45]\d\d\b/i).test(said);
}
// True for a look after which the change may be sent again.
function showsOutcome({ kind, name, args }, result, ok) {
  const call = kind === 'discovery' ? { lists: true } : behind(name, args);
  return !call.lists && !BESIDE.test(call.name) && !MANUAL.test(call.args?.action) && (ok || foundNothing(result, kind === 'local' && !SHELL.test(name)));
}

module.exports = { createFailover, failoverFor, withStandIn, withoutNotices, changesNothing, showsOutcome };
