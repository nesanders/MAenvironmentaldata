// ═════════════════════════════════════════════════════════════════════════════
// AMEND AI Analysis — Client-side Interactive Data Analysis
// ═════════════════════════════════════════════════════════════════════════════

// ─── State ───────────────────────────────────────────────────────────────────
const STATE = {
  worker: null,
  dbReady: false,
  schema: null,           // fallback: CREATE TABLE strings from sqlite_master
  semanticContext: null,  // preferred: rich context from db_semantic_context.txt
  extendedContext: null,
  workerBusy: false,
  artifactCounter: 0,
  pendingWorkerResolve: null,
  pendingWorkerReject: null,
  conversationHistory: [],   // [{role, content}] for multi-turn context
  parsedContext: null,       // parseSemanticContext(semanticContext), built lazily
  lastSelectedTables: [],    // tables used by the previous turn (for follow-ups)
};

const ARTIFACT_STORE = {}; // { [id]: { question, sql, queryResults, chartSpec, answerText } }

// ─── Constants ────────────────────────────────────────────────────────────────
const DB_URL = 'https://storage.googleapis.com/openamend-data/amend.db.gz';
const SCHEMA_QUERY = "SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name";
const MAX_PREVIEW_ROWS = 20;
const WRITE_BLOCK_RE = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE)\b/i;
// Max automatic SQL repair attempts: on a SQLite error we feed the failing SQL +
// error back to the model to correct, up to this many times, before giving up.
const MAX_SQL_RETRIES = 3;
// Table selection: rather than sending the full ~125 KB semantic context (~35k
// tokens, more than Groq's free tier accepts in one request) with every call, a
// cheap first call picks the relevant tables from a one-line-per-table catalog,
// and only those schema sections are sent for SQL generation.
const MAX_SELECTED_TABLES = 6;

// Build marker — bump when changing this file so a loaded page can be identified
// (logged to console and shown next to the DB-status line). Lets you confirm the
// browser is running the current JS rather than a cached/older build.
const AI_BUILD = 'explorer-links · 2026-12-18';

// Normalize model-generated SQL before execution. Currently quotes the reserved
// word "index" (a pandas artifact column) when it appears outside string
// literals. Applied to both first-pass and retried SQL.
function normalizeGeneratedSql(sql) {
  return sql.replace(/\b(index)\b(?=(?:[^"]*"[^"]*")*[^"]*$)/gi, '"index"');
}

const PROVIDER_CONFIG = {
  groq: {
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'openai/gpt-oss-120b',
    format: 'openai',
  },
  openai: {
    endpoint: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    format: 'openai',
  },
  gemini: {
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
    defaultModel: 'gemini-flash-latest',
    format: 'gemini',
  },
};

const DEFAULTS = {
  provider: 'groq',
  model: PROVIDER_CONFIG.groq.defaultModel,
  apiKey: '',
  useExtendedContext: false,
};

const MAX_HISTORY_TURNS = 3;  // user+assistant pairs to keep in context

// ─── Geographic Map Config ────────────────────────────────────────────────────
const GEO_CONFIG = {
  towns: {
    url: 'assets/geo_json/TOWNSSURVEY_POLYM_geojson_simple.json',
    featureidkey: 'properties.TOWN',
    normalize: function(v) { return String(v).toUpperCase().trim(); },
  },
  watersheds: {
    url: 'assets/geo_json/watshdp1_geojson_simple.json',
    featureidkey: 'properties.NAME',
    // GeoJSON watershed names are short (e.g. "MYSTIC", "CHARLES") but the DB
    // waterBody column has full names ("MYSTIC RIVER", "CHARLES RIVER"). Strip
    // common suffixes so they match.
    normalize: function(v) {
      return String(v).toUpperCase().trim()
        .replace(/\s+(RIVER|WATERSHED|BROOK|CREEK|HARBOR|CHANNEL|POND|LAKE|RESERVOIR|ESTUARY|BAY)$/i, '')
        .trim();
    },
  },
  census_bg: {
    url: 'assets/geo_json/cb_2017_25_bg_500k.json',
    featureidkey: 'properties.GEOID',
    normalize: function(v) { return String(v); },
  },
};
const GEO_CACHE = {};

// ─── Worker Management ────────────────────────────────────────────────────────

function initWorker() {
  // Worker path relative to page root — ai_analysis.html is at docs/
  STATE.worker = new Worker('assets/worker.sql.js');
  // The bundled worker.sql.js *throws* on a SQL error instead of posting a
  // reply, so errors arrive here. Settle the pending call and clear the busy
  // flag (otherwise every later query fails with "Worker is busy"). For 'exec'
  // the error resolves as {error} so the SQL auto-repair loop can act on it.
  STATE.worker.onerror = function(e) {
    if (e && e.preventDefault) e.preventDefault();
    var msg = String((e && e.message) || 'Unknown worker error').replace(/^Uncaught (Error: )?/, '');
    var resolve = STATE.pendingWorkerResolve;
    var reject = STATE.pendingWorkerReject;
    var action = STATE.pendingWorkerAction;
    STATE.pendingWorkerResolve = null;
    STATE.pendingWorkerReject = null;
    STATE.pendingWorkerAction = null;
    STATE.workerBusy = false;
    if (action === 'exec' && resolve) {
      resolve({ error: msg });
    } else if (reject) {
      reject(new Error(msg));
    } else {
      showChatError('Worker error: ' + msg);
    }
  };
  STATE.worker.onmessage = function(event) {
    if (STATE.pendingWorkerResolve) {
      var resolve = STATE.pendingWorkerResolve;
      STATE.pendingWorkerResolve = null;
      STATE.pendingWorkerReject = null;
      STATE.pendingWorkerAction = null;
      STATE.workerBusy = false;
      resolve(event.data);
    }
  };
}

function workerExec(message, transferables) {
  return new Promise(function(resolve, reject) {
    if (STATE.workerBusy) {
      reject(new Error('Worker is busy'));
      return;
    }
    STATE.workerBusy = true;
    STATE.pendingWorkerAction = message && message.action;
    STATE.pendingWorkerResolve = resolve;
    STATE.pendingWorkerReject = reject;
    if (transferables) {
      STATE.worker.postMessage(message, transferables);
    } else {
      STATE.worker.postMessage(message);
    }
  });
}

// ─── IndexedDB Cache ──────────────────────────────────────────────────────────

const IDB_NAME = 'amend-ai';
const IDB_STORE = 'db-cache';
const IDB_KEY = 'amend.db';

function idbOpen() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = function(e) {
      e.target.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror = function(e) { reject(e.target.error); };
  });
}

function idbGet(idb) {
  return new Promise(function(resolve, reject) {
    var tx = idb.transaction(IDB_STORE, 'readonly');
    var req = tx.objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = function(e) { resolve(e.target.result || null); };
    req.onerror = function(e) { reject(e.target.error); };
  });
}

function idbPut(idb, buffer) {
  return new Promise(function(resolve, reject) {
    var tx = idb.transaction(IDB_STORE, 'readwrite');
    var req = tx.objectStore(IDB_STORE).put(buffer, IDB_KEY);
    req.onsuccess = function() { resolve(); };
    req.onerror = function(e) { reject(e.target.error); };
  });
}

// ─── Database Loading ─────────────────────────────────────────────────────────

function initDatabase() {
  // Called at page load. Try to restore from IndexedDB cache first.
  var statusText = document.getElementById('ai-db-status-text');
  idbOpen()
    .then(function(idb) {
      return idbGet(idb).then(function(cached) {
        if (cached) {
          statusText.textContent = 'Loading database from cache…';
          return openAndReady(cached, true);
        } else {
          // No cache — show the Load button
          statusText.textContent = 'Database not loaded.';
          document.getElementById('ai-load-db').style.display = '';
        }
      });
    })
    .catch(function() {
      // IndexedDB unavailable (e.g. private browsing on some browsers) — show Load button
      statusText.textContent = 'Database not loaded.';
      document.getElementById('ai-load-db').style.display = '';
    });
}

function loadDatabase(forceRefresh) {
  // Download from network, save to cache, then open.
  var progressWrap = document.getElementById('ai-db-progress-wrap');
  var progressEl = document.getElementById('ai-db-progress');
  var progressLabel = document.getElementById('ai-db-progress-label');
  var statusText = document.getElementById('ai-db-status-text');
  var loadBtn = document.getElementById('ai-load-db');
  var refreshBtn = document.getElementById('ai-refresh-db');

  loadBtn.style.display = 'none';
  refreshBtn.style.display = 'none';
  progressWrap.style.display = 'block';
  statusText.textContent = 'Downloading database…';

  var xhr = new XMLHttpRequest();
  xhr.open('GET', DB_URL, true);
  xhr.responseType = 'arraybuffer';

  xhr.onprogress = function(e) {
    if (e.lengthComputable) {
      var pct = Math.round((e.loaded / e.total) * 100);
      progressEl.value = pct;
      progressLabel.textContent = pct + '%';
    }
  };

  xhr.onerror = function() {
    setDBError('Download failed. Check network connection.');
    if (forceRefresh) document.getElementById('ai-refresh-db').style.display = '';
    else document.getElementById('ai-load-db').style.display = '';
  };

  xhr.onload = function() {
    if (this.status !== 200) {
      setDBError('Download failed: HTTP ' + this.status + '. Check that the database is accessible.');
      if (forceRefresh) document.getElementById('ai-refresh-db').style.display = '';
      else document.getElementById('ai-load-db').style.display = '';
      return;
    }
    var buffer = this.response;
    statusText.textContent = 'Saving to local cache…';
    idbOpen()
      .then(function(idb) { return idbPut(idb, buffer); })
      .catch(function(e) { console.warn('IndexedDB cache write failed:', e); })
      .then(function() { return openAndReady(buffer, false); });
  };

  xhr.send();
}

function openAndReady(buffer, fromCache) {
  var statusText = document.getElementById('ai-db-status-text');
  statusText.textContent = fromCache ? 'Restoring database from cache…' : 'Opening database…';
  return openDBInWorker(buffer)
    .then(function() { return loadSchema(); })
    .then(function(schema) {
      STATE.schema = schema;
      STATE.dbReady = true;
      var useExt = loadSettings().useExtendedContext;
      if (useExt) return loadExtendedContext();
    })
    .then(function() { onDBReady(fromCache); })
    .catch(function(err) { setDBError('Error: ' + err.message); });
}

function openDBInWorker(arrayBuffer) {
  // Clone buffer twice to safely attempt transfer + fallback
  var copy1 = arrayBuffer.slice(0);
  var copy2 = arrayBuffer.slice(0);

  return workerExec({ action: 'open', buffer: new Uint8Array(copy1) }, [copy1])
    .catch(function() {
      // Fallback: transfer failed, try without transferable
      STATE.workerBusy = false;
      return workerExec({ action: 'open', buffer: new Uint8Array(copy2) });
    });
}

function loadSchema() {
  return workerExec({ action: 'exec', sql: SCHEMA_QUERY })
    .then(function(data) {
      if (!data.results || data.results.length === 0) return '';
      var rows = data.results[0].values;
      return rows.map(function(r) { return r[1]; }).join('\n\n');
    });
}

function loadExtendedContext() {
  // Fetch data dictionary + methodology excerpts
  return Promise.all([
    fetchExtendedContext(),
  ]).then(function() {
    // Context loaded and cached in STATE.extendedContext
  }).catch(function(err) {
    console.warn('Failed to load extended context:', err);
    // Silently fall back to schema-only mode
    STATE.extendedContext = null;
  });
}

function fetchExtendedContext() {
  // Fetch docs/data/data_stats.yml for table descriptions
  // This is a simplified version; in production you might fetch more
  // For now, just fetch a brief context string
  return fetch('data/data_stats.yml')
    .then(function(r) { return r.text(); })
    .then(function(text) {
      // Parse YAML as simple key-value (not a full YAML parser)
      // Extract table descriptions
      var lines = text.split('\n');
      var context = 'Data Tables:\n';
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].includes('MADEP') || lines[i].includes('EEA') || lines[i].includes('CSO')) {
          context += lines[i] + '\n';
        }
      }
      STATE.extendedContext = context || null;
    });
}

function fetchSemanticContext() {
  // Fetch the pre-generated semantic context (schema + sample rows + column notes).
  // This is a static asset so it can be fetched immediately on page load,
  // independently of DB loading. Falls back to raw schema from sqlite_master if unavailable.
  fetch('assets/db_semantic_context.txt?v=' + document.querySelector('meta[name="build-date"]')?.content || Date.now())
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(function(text) {
      STATE.semanticContext = text;
      console.log('[AI] Semantic context loaded (' + Math.round(text.length / 1024) + ' KB)');
    })
    .catch(function(err) {
      console.warn('[AI] Semantic context unavailable, will fall back to raw schema:', err.message);
    });
}

function onDBReady(fromCache) {
  var statusEl = document.getElementById('ai-db-status');
  statusEl.classList.remove('ai-db-status--error');
  document.getElementById('ai-db-status-text').textContent =
    fromCache ? '✓ Database loaded from cache.' : '✓ Database loaded.';
  document.getElementById('ai-db-progress-wrap').style.display = 'none';
  document.getElementById('ai-load-db').style.display = 'none';
  document.getElementById('ai-refresh-db').style.display = '';
  document.getElementById('ai-submit').disabled = false;
  document.getElementById('ai-question').placeholder =
    'Ask a question about the environmental data… (Shift+Enter for newline, Enter to submit)';
}

function setDBError(message) {
  var statusEl = document.getElementById('ai-db-status');
  statusEl.classList.add('ai-db-status--error');
  document.getElementById('ai-db-status-text').textContent = message;
  document.getElementById('ai-db-progress-wrap').style.display = 'none';
}

// ─── Settings Management ──────────────────────────────────────────────────────

// Model IDs providers have removed. A saved setting naming one of these is
// treated as unset, so returning users get the current default instead of a
// "model does not exist" error. (Groq dropped both Llama models by Dec 2026.)
const RETIRED_MODELS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];

function loadSettings() {
  var savedModel = localStorage.getItem('ai_model');
  if (RETIRED_MODELS.indexOf(savedModel) >= 0) {
    savedModel = null;
    localStorage.removeItem('ai_model');
    if (RETIRED_MODELS.indexOf(localStorage.getItem('ai_model_custom')) >= 0) {
      localStorage.removeItem('ai_model_custom');
    }
  }
  var provider = localStorage.getItem('ai_provider') || DEFAULTS.provider;
  return {
    provider: provider,
    model: savedModel || PROVIDER_CONFIG[provider].defaultModel,
    apiKey: localStorage.getItem('ai_api_key') || DEFAULTS.apiKey,
    useExtendedContext: localStorage.getItem('ai_use_extended_context') === 'true',
  };
}

function getModelFromUI(provider) {
  var custom = document.getElementById('ai-model-custom').value.trim();
  if (custom) return custom;
  return document.getElementById('ai-model-select-' + provider).value;
}

function updateModelUI(provider) {
  ['groq', 'openai', 'gemini'].forEach(function(p) {
    document.getElementById('ai-model-select-' + p).style.display = p === provider ? '' : 'none';
  });
}

function saveSettings() {
  var provider = document.getElementById('ai-provider').value;
  var model = getModelFromUI(provider);
  var apiKey = document.getElementById('ai-api-key').value.trim();
  var useExt = document.getElementById('ai-use-extended-context').checked;

  localStorage.setItem('ai_provider', provider);
  localStorage.setItem('ai_model', model || PROVIDER_CONFIG[provider].defaultModel);
  localStorage.setItem('ai_model_custom', document.getElementById('ai-model-custom').value.trim());
  localStorage.setItem('ai_api_key', apiKey);
  localStorage.setItem('ai_use_extended_context', useExt ? 'true' : 'false');

  document.getElementById('ai-settings-saved').style.display = 'inline';
  setTimeout(function() {
    document.getElementById('ai-settings-saved').style.display = 'none';
  }, 2000);

  if (apiKey) {
    setModelListStatus('fetching');
    fetchLiveModels(provider, apiKey).then(function(models) {
      if (models && models.length) {
        repopulateModelDropdown(provider, models);
        setModelListStatus('updated', models.length);
      } else {
        setModelListStatus('');
      }
    }).catch(function() { setModelListStatus(''); });
  }
}

function setModelListStatus(state, count) {
  var el = document.getElementById('ai-model-list-status');
  if (!el) return;
  if (!state) { el.style.display = 'none'; return; }
  el.style.display = 'inline';
  if (state === 'fetching') {
    el.style.color = '#888';
    el.textContent = 'Fetching model list…';
  } else if (state === 'updated') {
    el.style.color = 'green';
    el.textContent = '✓ ' + count + ' models loaded';
    setTimeout(function() {
      el.style.transition = 'opacity 1s';
      el.style.opacity = '0';
      setTimeout(function() {
        el.style.display = 'none';
        el.style.opacity = '';
        el.style.transition = '';
      }, 1000);
    }, 2500);
  }
}

// Fetch the live model list from the provider's discovery endpoint.
// Returns a Promise resolving to [{value, label}] or rejects on error.
function fetchLiveModels(provider, apiKey) {
  if (provider === 'groq') {
    return fetch('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': 'Bearer ' + apiKey }
    }).then(function(r) { return r.json(); }).then(function(data) {
      if (!data.data) return [];
      // Exclude audio/speech/vision-only models
      var excludeRe = /whisper|tts|transcri|vision(?!.*instruct)/i;
      return data.data
        .filter(function(m) { return m.object === 'model' && !excludeRe.test(m.id); })
        .map(function(m) { return m.id; })
        .sort()
        .map(function(id) { return { value: id, label: id }; });
    });
  }
  if (provider === 'openai') {
    return fetch('https://api.openai.com/v1/models', {
      headers: { 'Authorization': 'Bearer ' + apiKey }
    }).then(function(r) { return r.json(); }).then(function(data) {
      if (!data.data) return [];
      // Chat-capable: gpt-* and o-series; exclude non-chat variants
      var includeRe = /^(gpt-|o\d|o-)/;
      var excludeRe = /realtime|audio|tts|transcri|search|instruct|vision(?!.*turbo)|babbage|davinci|ada|curie/i;
      return data.data
        .filter(function(m) { return includeRe.test(m.id) && !excludeRe.test(m.id); })
        .map(function(m) { return m.id; })
        .sort()
        .map(function(id) { return { value: id, label: id }; });
    });
  }
  if (provider === 'gemini') {
    return fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey))
      .then(function(r) { return r.json(); }).then(function(data) {
        if (!data.models) return [];
        // Exclude embedding, AQA, and image-generation-only models
        var excludeRe = /embedding|aqa|imagen/i;
        return data.models
          .filter(function(m) {
            var id = m.name.replace(/^models\//, '');
            return !excludeRe.test(id) &&
              m.supportedGenerationMethods &&
              m.supportedGenerationMethods.indexOf('generateContent') !== -1;
          })
          .map(function(m) { return m.name.replace(/^models\//, ''); })
          .sort()
          .map(function(id) { return { value: id, label: id }; });
      });
  }
  return Promise.resolve([]);
}

// Replace a provider's model <select> with live models, preserving selection.
function repopulateModelDropdown(provider, models) {
  var sel = document.getElementById('ai-model-select-' + provider);
  if (!sel) return;
  var currentVal = sel.value;
  var defaultVal = PROVIDER_CONFIG[provider].defaultModel;
  sel.innerHTML = '';
  models.forEach(function(m) {
    var opt = document.createElement('option');
    opt.value = m.value;
    opt.textContent = m.value === defaultVal ? m.label + ' (default)' : m.label;
    sel.appendChild(opt);
  });
  // Restore previous selection if still available, else use default
  var found = false;
  for (var i = 0; i < sel.options.length; i++) {
    if (sel.options[i].value === currentVal) { sel.selectedIndex = i; found = true; break; }
  }
  if (!found) {
    for (var j = 0; j < sel.options.length; j++) {
      if (sel.options[j].value === defaultVal) { sel.selectedIndex = j; break; }
    }
  }
}

function populateSettingsUI() {
  var s = loadSettings();
  document.getElementById('ai-provider').value = s.provider;
  updateModelUI(s.provider);

  // Try to select saved model in the provider's dropdown
  var sel = document.getElementById('ai-model-select-' + s.provider);
  if (sel) {
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === s.model) { sel.selectedIndex = i; break; }
    }
  }
  // Restore custom override if saved
  var savedCustom = localStorage.getItem('ai_model_custom') || '';
  document.getElementById('ai-model-custom').value = savedCustom;

  document.getElementById('ai-use-extended-context').checked = s.useExtendedContext;
  // Do NOT pre-fill API key for security
}

// ─── LLM API Calls ───────────────────────────────────────────────────────────

function callLLM(messages, jsonMode) {
  var s = loadSettings();
  var cfg = PROVIDER_CONFIG[s.provider];
  var model = s.model || cfg.defaultModel;
  var apiKey = s.apiKey;

  if (!apiKey) return Promise.reject(new Error('No API key set. Open API Settings above.'));

  if (cfg.format === 'openai') {
    return callOpenAICompat(cfg.endpoint, apiKey, model, messages, jsonMode);
  } else if (cfg.format === 'gemini') {
    return callGemini(cfg.endpoint, apiKey, model, messages);
  }
}

function callOpenAICompat(endpoint, apiKey, model, messages, jsonMode) {
  var body = {
    model: model,
    messages: messages,
    temperature: 0.1,
  };
  if (jsonMode) {
    body.response_format = { type: 'json_object' };
  }
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
    },
    body: JSON.stringify(body),
  }).then(function(r) {
    if (!r.ok) return r.text().then(function(t) {
      throw new Error('LLM API error ' + r.status + ': ' + t);
    });
    return r.json();
  }).then(function(data) {
    if (!data.choices || !data.choices[0] || !data.choices[0].message) {
      throw new Error('Unexpected LLM response format');
    }
    return data.choices[0].message.content;
  });
}

function callGemini(endpointTemplate, apiKey, model, messages) {
  // Convert OpenAI-style messages to Gemini format
  var systemMsg = messages.find(function(m) { return m.role === 'system'; });
  var userMsgs = messages.filter(function(m) { return m.role !== 'system'; });

  var contents = userMsgs.map(function(m) {
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    };
  });

  var body = { contents: contents };
  if (systemMsg) {
    body.systemInstruction = { parts: [{ text: systemMsg.content }] };
  }
  body.generationConfig = {
    responseMimeType: 'application/json',
    temperature: 0.1,
  };

  var url = endpointTemplate.replace('{model}', model) + '?key=' + apiKey;

  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(function(r) {
    if (!r.ok) return r.text().then(function(t) {
      throw new Error('Gemini API error ' + r.status + ': ' + t);
    });
    return r.json();
  }).then(function(data) {
    if (!data.candidates || !data.candidates[0] || !data.candidates[0].content) {
      throw new Error('Unexpected Gemini response format');
    }
    return data.candidates[0].content.parts[0].text;
  });
}

function parseJSON(text) {
  // Strip markdown code fences if present
  var cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    // Models sometimes wrap the JSON in prose or append commentary after the
    // closing brace ("Unexpected non-whitespace character after JSON…").
    // Fall back to extracting the first balanced {...} object and parse that.
    var obj = extractFirstJSONObject(cleaned);
    if (obj !== null) return JSON.parse(obj);
    throw e;
  }
}

// Return the first balanced top-level {...} object in a string, ignoring braces
// inside string literals (escape-aware), or null if none is found.
function extractFirstJSONObject(s) {
  var start = s.indexOf('{');
  if (start < 0) return null;
  var depth = 0, inStr = false, esc = false;
  for (var i = start; i < s.length; i++) {
    var c = s.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

// ─── Semantic Context Parsing & Table Selection ──────────────────────────────

var TABLE_SECTIONS_MARKER = '\n## Table Schemas and Sample Data';

// Split db_semantic_context.txt into the global preamble (data notes + join
// relationships), one section per table, and a compact catalog. Pure function.
//   returns { preamble, sections: {name: text}, catalog: [{name, rows, desc}] }
function parseSemanticContext(text) {
  var idx = text.indexOf(TABLE_SECTIONS_MARKER);
  if (idx < 0) return { preamble: text, sections: {}, catalog: [] };
  var preamble = text.slice(0, idx).trim();
  var rest = text.slice(idx + TABLE_SECTIONS_MARKER.length);
  var sections = {};
  var catalog = [];
  rest.split(/\n(?=### )/).forEach(function(chunk) {
    var m = chunk.match(/^### (\S+)(?: \(([\d,]+) rows\))?[^\n]*\n([^\n]*)/);
    if (!m) return;
    var name = m[1];
    sections[name] = chunk.replace(/\n-{3,}\s*$/, '').trim();
    var desc = (m[3] || '').trim();
    // First sentence, capped, keeps the catalog to ~2k tokens for 35 tables.
    var firstSentence = desc.split(/(?<=\.)\s/)[0];
    if (firstSentence.length > 220) firstSentence = firstSentence.slice(0, 217) + '…';
    catalog.push({ name: name, rows: m[2] || '', desc: firstSentence });
  });
  return { preamble: preamble, sections: sections, catalog: catalog };
}

function formatCatalog(catalog, exclude) {
  var skip = {};
  (exclude || []).forEach(function(n) { skip[n] = true; });
  return catalog
    .filter(function(t) { return !skip[t.name]; })
    .map(function(t) {
      return '- ' + t.name + (t.rows ? ' (' + t.rows + ' rows)' : '') + ': ' + t.desc;
    })
    .join('\n');
}

// Keep only names that exist in the catalog (case-insensitive), deduplicated,
// in order, capped at MAX_SELECTED_TABLES. Pure function.
function validateTableSelection(names, parsed) {
  if (!Array.isArray(names)) return [];
  var byLower = {};
  Object.keys(parsed.sections).forEach(function(n) { byLower[n.toLowerCase()] = n; });
  var out = [];
  names.forEach(function(n) {
    var real = byLower[String(n).trim().replace(/^["`]|["`]$/g, '').toLowerCase()];
    if (real && out.indexOf(real) < 0) out.push(real);
  });
  return out.slice(0, MAX_SELECTED_TABLES);
}

// Table names referenced by a SQLite "no such table" error, if any. Pure.
function missingTableFromError(errorMsg) {
  var m = String(errorMsg || '').match(/no such table:\s*["`]?([\w.]+)/i);
  return m ? m[1].replace(/^main\./, '') : null;
}

function getParsedContext() {
  if (!STATE.semanticContext) return null;
  if (!STATE.parsedContext) STATE.parsedContext = parseSemanticContext(STATE.semanticContext);
  return STATE.parsedContext.catalog.length ? STATE.parsedContext : null;
}

function buildTableSelectionPrompt(parsed) {
  return [
    'You select database tables for a SQL analyst working on Massachusetts environmental data (SQLite).',
    'Here is every table, with its row count and a one-line description:',
    '',
    formatCatalog(parsed.catalog),
    '',
    'Pick the tables needed to answer the user\'s latest question, including any lookup/mapping',
    'tables needed for joins (e.g. CSO_WatershedMapping, CSO_303d_Mapping). Prefer the newer, preferred',
    'table when two cover the same topic. Choose at most ' + MAX_SELECTED_TABLES + ', usually 1-3.',
    'If the question is conversational or asks what data exists, return an empty list.',
    '',
    'Respond with ONLY valid JSON: {"tables": ["TableName", ...]}',
  ].join('\n');
}

// Ask the model which tables a question needs. Resolves to an array of valid
// table names (possibly empty), or null if selection is unavailable/failed, in
// which case the caller falls back to the full context.
async function selectTables(question) {
  var parsed = getParsedContext();
  if (!parsed) return null;
  try {
    var messages = [{ role: 'system', content: buildTableSelectionPrompt(parsed) }]
      .concat(STATE.conversationHistory.map(function(m) {
        // Prior answers carry SQL; trim to keep this call cheap.
        return { role: m.role, content: String(m.content).slice(0, 1500) };
      }))
      .concat([{ role: 'user', content: question }]);
    var reply = parseJSON(await callLLM(messages, true));
    var tables = validateTableSelection(reply.tables, parsed);
    // Follow-ups usually build on the previous query's tables.
    if (STATE.conversationHistory.length) {
      STATE.lastSelectedTables.forEach(function(t) {
        if (tables.indexOf(t) < 0 && tables.length < MAX_SELECTED_TABLES) tables.push(t);
      });
    }
    return tables;
  } catch (err) {
    console.warn('[AI] Table selection failed, using full context:', err.message);
    return null;
  }
}

// ─── System Prompts ──────────────────────────────────────────────────────────

// selectedTables: array of table names → send only those schema sections plus
// the preamble and a catalog of the rest; null/undefined → full context (legacy).
function buildStage1SystemPrompt(schema, selectedTables) {
  var parts = [
    'You are an expert data analyst for Massachusetts environmental data.',
    '',
  ];

  var parsed = Array.isArray(selectedTables) ? getParsedContext() : null;
  // Prefer the pre-generated semantic context (schema + sample rows + column notes);
  // fall back to raw CREATE TABLE strings from sqlite_master if unavailable.
  if (parsed) {
    parts.push(
      'The user is querying a SQLite database. Global notes and join patterns follow:',
      '',
      parsed.preamble,
      '',
      '## Table Schemas and Sample Data (tables selected for this question)',
      '',
    );
    selectedTables.forEach(function(t) { parts.push(parsed.sections[t], '', '---', ''); });
    var others = formatCatalog(parsed.catalog, selectedTables);
    if (others) {
      parts.push(
        '## Other tables in the database (schemas not shown)',
        others,
        '',
        'If answering requires one of these other tables, do not guess its columns. Instead respond with',
        '{"sql": null, "need_tables": ["TableName", ...]} and its schema will be provided.',
        '',
      );
    }
  } else if (STATE.semanticContext) {
    parts.push(
      'The user is querying a SQLite database. The complete schema, sample rows, and column notes follow:',
      '',
      STATE.semanticContext,
      '',
    );
  } else {
    parts.push(
      'The user is querying a SQLite database. Here is the complete schema:',
      '',
      '```sql',
      schema,
      '```',
      '',
      '## Data Notes',
      '- Geographic text fields (municipality, Town, waterBody) are stored ALL CAPS.',
      '  Always filter with: WHERE UPPER(column) = UPPER(\'value\')',
      '',
    );
  }

  if (STATE.extendedContext) {
    parts.push('## Additional Background Context', STATE.extendedContext, '');
  }

  parts.push(
    'When the user asks a question, respond with ONLY valid JSON in this exact format:',
    '{',
    '  "sql": "SELECT ... ;",',
    '  "chart_spec": { ... },',
    '  "reasoning": "One sentence explaining your approach"',
    '}',
    '',
    'If the question is conversational, a meta-question about the data (e.g. "what datasets are available?"), or cannot be answered with SQL, respond with:',
    '{',
    '  "sql": null,',
    '  "reasoning": null,',
    '  "answer": "Your full plain-text answer here"',
    '}',
    '',
    'chart_spec types:',
    '- Standard charts: type = "bar", "line", "scatter", "histogram", "pie", "table"',
    '  Fields: "x", "y", "color" (optional grouping), "title"',
    '',
    '- Choropleth map: type = "map"',
    '  Use when results contain town names, watershed names, or census block group IDs.',
    '  Fields: "geography" ("towns"|"watersheds"|"census_bg"), "geo_id_col" (column with geographic ID), "value_col" (numeric column to color by), "title"',
    '  Geographic ID columns: Town names are uppercase (e.g. "BOSTON"). Watershed names are uppercase (e.g. "CHARLES"). GEOID is a 12-digit string.',
    '  Common columns: Town/municipality → towns; Watershed/waterBody → watersheds; GEOID → census_bg',
    '',
    '- Point map: type = "scatter_map"',
    '  Use when results contain latitude and longitude columns.',
    '  Fields: "lat_col", "lon_col", "text_col" (optional label), "value_col" (optional color/size), "title"',
    '',
    'SQL rules:',
    '- Never reference the column named "index" — it is a pandas artifact and a reserved SQLite keyword; always omit it',
    '- Write valid SQLite SELECT statements only',
    '- The SQLite engine does not support window functions. Never use OVER(), PARTITION BY, ROW_NUMBER(), RANK(), DENSE_RANK(), NTILE(), LAG(), LEAD(), or FILTER(...).',
    '- To pick the top row(s) within each group, use a correlated subquery instead of a window function: for the single top row per group, keep rows whose value equals (SELECT MAX(value) FROM t2 WHERE t2.group_key = t.group_key); for the top N per group, keep rows whose count of higher-valued peers in the same group is less than N.',
    '- Never use INSERT, UPDATE, DELETE, DROP, CREATE, ALTER, or TRUNCATE',
    '- Use LIMIT 500 for row-level queries; no LIMIT for aggregations by geography',
    '- Column names must exactly match the schema above',
    '- For map queries, always include the geographic ID column (Town, municipality, waterBody, GEOID, latitude, longitude)',
    '- If the question cannot be answered with available tables, set sql to null and explain in reasoning',
    '- If the user asks a follow-up, refer to prior SQL in the conversation to build on it',
    '- For scatter_map queries, do NOT filter on latitude IS NOT NULL or longitude IS NOT NULL — include all rows and let the map handle missing values'
  );

  return parts.join('\n');
}

function buildStage2SystemPrompt() {
  return [
    'You are an expert data analyst interpreting query results.',
    'The user asked a question, SQL was executed, and you have the results.',
    'Respond with ONLY valid JSON in this exact format:',
    '{',
    '  "answer": "Clear, concise natural language answer (1-3 sentences)",',
    '  "chart_spec": { ... }',
    '}',
    '',
    'chart_spec types (choose best for the data):',
    '- Standard: type = "bar"|"line"|"scatter"|"histogram"|"pie"|"table". Fields: "x", "y", "color", "title"',
    '- Choropleth map: type = "map". Fields: "geography" ("towns"|"watersheds"|"census_bg"), "geo_id_col", "value_col", "title"',
    '- Point map: type = "scatter_map". Fields: "lat_col", "lon_col", "text_col", "value_col", "title"',
    '',
    'Guidelines:',
    '- The answer must directly address the user question using the actual data values',
    '- If results have a Town or municipality column, prefer type "map" with geography "towns"',
    '- If results have a Watershed or Waterbody column, prefer type "map" with geography "watersheds"',
    '- If results have latitude/longitude columns, prefer type "scatter_map"',
    '- Verify all column names in chart_spec exactly match the actual result columns',
    '- If the data has only one row or is not visual, set chart_spec.type to "table"',
    '- Do not invent numbers not present in the results',
  ].join('\n');
}

// ─── Main Analysis Flow ───────────────────────────────────────────────────────

async function runAnalysis(question) {
  if (!STATE.dbReady) throw new Error('Database not loaded yet.');
  if (STATE.workerBusy) throw new Error('A query is already running. Please wait.');

  // Stage 0: pick the relevant tables so stage 1 gets a small prompt.
  appendChatMessage('assistant', '⏳ Selecting relevant tables…', 'status');
  var selectedTables = await selectTables(question);
  STATE.currentTables = selectedTables;
  if (selectedTables && selectedTables.length) {
    appendSqlDiagnostic('Using tables: ' + selectedTables.join(', '), null, 'attempt');
  }

  // Stage 1: question + schema + history → SQL + chart_spec
  updateLastStatus('⏳ Generating SQL query…');
  var stage1 = await generateStage1(question, selectedTables);

  // The model asked for tables it wasn't shown: add them and try once more.
  if (!stage1.sql && selectedTables && Array.isArray(stage1.need_tables)) {
    var extra = validateTableSelection(stage1.need_tables, getParsedContext())
      .filter(function(t) { return selectedTables.indexOf(t) < 0; });
    if (extra.length) {
      selectedTables = selectedTables.concat(extra).slice(0, MAX_SELECTED_TABLES + 2);
      STATE.currentTables = selectedTables;
      appendSqlDiagnostic('Adding tables: ' + extra.join(', '), null, 'attempt');
    }
    // Retry once either way; if nothing new was added, the requested schemas
    // were already in the prompt, so say so.
    stage1 = await generateStage1(question, selectedTables,
      extra.length ? null : 'The schemas for those tables are already included above. Write the SQL now.');
  }

  // If the LLM chose not to generate SQL (conversational / meta question), show the
  // reasoning as a plain chat reply and stop — no artifact, no error.
  if (!stage1.sql) {
    var conversationalAnswer = stage1.reasoning || stage1.answer || stage1.error || 'No SQL was generated.';
    STATE.lastSelectedTables = selectedTables || [];
    removeLastStatus();
    appendChatMessage('assistant', conversationalAnswer, 'answer', null);
    STATE.conversationHistory.push({ role: 'user', content: question });
    STATE.conversationHistory.push({ role: 'assistant', content: conversationalAnswer });
    if (STATE.conversationHistory.length > MAX_HISTORY_TURNS * 2) {
      STATE.conversationHistory = STATE.conversationHistory.slice(-MAX_HISTORY_TURNS * 2);
    }
    return;
  }

  // Quote bare `index` keyword (pandas artifact; reserved SQLite word).
  // Matches `index` that is not already inside quotes and not part of a longer word.
  stage1.sql = normalizeGeneratedSql(stage1.sql);

  // SQL safety check
  if (WRITE_BLOCK_RE.test(stage1.sql)) {
    throw new Error('Generated SQL contains disallowed operations.');
  }

  updateLastStatus('⏳ Executing SQL query…');

  // Execute SQL via worker, with a guarded auto-repair loop: on a SQLite error
  // we feed the failing SQL + error back to the model to correct, then re-run,
  // up to MAX_SQL_RETRIES times. Recovers from errors the engine raises (e.g.
  // unsupported syntax) without the user having to click "Fix error".
  // Each attempt is recorded; diagnostics are rendered once at the end so a
  // single-attempt success shows just the SQL that ran (no "initial vs final"),
  // while a revised query shows the final SQL plus a collapsed list of the
  // earlier attempts. See renderSqlDiagnostics().
  var sqlAttempts = [];
  var sqlResult = await workerExec({ action: 'exec', sql: stage1.sql });
  sqlAttempts.push({ sql: stage1.sql, error: sqlResult.error || null });
  for (var attempt = 1; sqlResult.error && attempt <= MAX_SQL_RETRIES; attempt++) {
    var missing = missingTableFromError(sqlResult.error);
    var parsedCtx = getParsedContext();
    if (missing && STATE.currentTables && parsedCtx) {
      var add = validateTableSelection([missing], parsedCtx);
      if (add.length && STATE.currentTables.indexOf(add[0]) < 0) {
        STATE.currentTables = STATE.currentTables.concat(add);
      }
    }
    stage1 = await retrySQLWithError(question, stage1.sql, sqlResult.error, attempt);
    if (!stage1.sql) {
      renderSqlDiagnostics(sqlAttempts, null);
      throw new Error('SQL error and the model did not return a corrected query: ' + sqlResult.error);
    }
    stage1.sql = normalizeGeneratedSql(stage1.sql);
    if (WRITE_BLOCK_RE.test(stage1.sql)) {
      throw new Error('Retry produced SQL with disallowed operations.');
    }
    sqlResult = await workerExec({ action: 'exec', sql: stage1.sql });
    sqlAttempts.push({ sql: stage1.sql, error: sqlResult.error || null });
  }
  if (sqlResult.error) {
    renderSqlDiagnostics(sqlAttempts, null);
    throw new Error('SQL error after ' + MAX_SQL_RETRIES + ' repair attempts: ' + sqlResult.error);
  }
  renderSqlDiagnostics(sqlAttempts, stage1.sql);

  var queryResults = sqlResult.results && sqlResult.results[0];
  // sql.js returns [] (empty array) for a SELECT that matched 0 rows — results[0] is undefined
  if (!queryResults) {
    if (Array.isArray(sqlResult.results) && sqlResult.results.length === 0) {
      throw new Error(
        'Query returned 0 rows. The filters may not match any records.\n\nSQL:\n' + stage1.sql +
        '\n\nTry broadening the query (remove WHERE clauses, check spelling of values).'
      );
    }
    throw new Error(
      'Query returned no result set — the SQL may not be a SELECT statement, or the query failed silently.\n\nSQL attempted:\n' + stage1.sql
    );
  }
  if (queryResults.values.length === 0) {
    throw new Error(
      'Query returned 0 rows. The filters may not match any records.\n\nSQL:\n' + stage1.sql +
      '\n\nColumns expected: ' + queryResults.columns.join(', ') +
      '\n\nTry broadening the query (remove WHERE clauses, check spelling of values).'
    );
  }

  // Stage 2: question + SQL + preview rows → answer + refined chart_spec
  updateLastStatus('⏳ Interpreting results…');
  var preview = formatResultsForLLM(queryResults, MAX_PREVIEW_ROWS);
  var stage2Messages = [
    { role: 'system', content: buildStage2SystemPrompt() },
    {
      role: 'user',
      content: [
        'Question: ' + question,
        '',
        'SQL executed:',
        '```sql',
        stage1.sql,
        '```',
        '',
        'Query results (up to ' + MAX_PREVIEW_ROWS + ' rows):',
        preview,
      ].join('\n'),
    },
  ];

  var stage2Text = await callLLM(stage2Messages, true);
  var stage2 = parseJSON(stage2Text);

  // Create artifact
  removeLastStatus();
  var chartSpec = stage2.chart_spec || stage1.chart_spec || { type: 'table', x: queryResults.columns[0], y: queryResults.columns[1] };
  var artifactId = await createArtifact(question, stage1.sql, queryResults, chartSpec, stage2.answer);
  appendChatMessage('assistant', stage2.answer, 'answer', artifactId);

  STATE.lastSelectedTables = STATE.currentTables || [];

  // Append to conversation history for follow-up context
  STATE.conversationHistory.push(
    { role: 'user', content: question },
    {
      role: 'assistant',
      content: 'Answer: ' + stage2.answer + '\n\nSQL used:\n' + stage1.sql +
                '\n\nResult columns: ' + queryResults.columns.join(', ') +
                '\nData preview:\n' + formatResultsForLLM(queryResults, 5),
    }
  );
  // Keep only last MAX_HISTORY_TURNS pairs
  if (STATE.conversationHistory.length > MAX_HISTORY_TURNS * 2) {
    STATE.conversationHistory = STATE.conversationHistory.slice(-MAX_HISTORY_TURNS * 2);
  }
}

async function generateStage1(question, selectedTables, note) {
  var messages = [
    { role: 'system', content: buildStage1SystemPrompt(STATE.schema, selectedTables) },
    ...STATE.conversationHistory,
    { role: 'user', content: note ? question + '\n\n(' + note + ')' : question },
  ];
  return parseJSON(await callLLM(messages, true));
}

async function retrySQLWithError(question, failedSQL, errorMsg, attempt) {
  var label = attempt ? ' (attempt ' + attempt + '/' + MAX_SQL_RETRIES + ')' : '';
  updateLastStatus('⚠️ SQL error, retrying with correction' + label + '…');
  // Keep the conversation history so a repaired follow-up still has its context.
  var retryMessages = [
    { role: 'system', content: buildStage1SystemPrompt(STATE.schema, STATE.currentTables) },
    ...STATE.conversationHistory,
    { role: 'user', content: question },
    { role: 'assistant', content: JSON.stringify({ sql: failedSQL, reasoning: '' }) },
    {
      role: 'user',
      content: 'That SQL produced an error: "' + errorMsg + '". Please fix the SQL and return corrected JSON.',
    },
  ];
  var retryText = await callLLM(retryMessages, true);
  return parseJSON(retryText);
}

// ─── GeoJSON Loading ─────────────────────────────────────────────────────────

function loadGeoJSON(geography) {
  if (GEO_CACHE[geography]) return Promise.resolve(GEO_CACHE[geography]);
  var cfg = GEO_CONFIG[geography];
  if (!cfg) return Promise.reject(new Error('Unknown geography: ' + geography));
  return fetch(cfg.url)
    .then(function(r) {
      if (!r.ok) throw new Error('Failed to load map data (' + r.status + ')');
      return r.json();
    })
    .then(function(data) {
      GEO_CACHE[geography] = data;
      return data;
    });
}

// ─── Plotly Chart Rendering ──────────────────────────────────────────────────

function buildPlotlyFigure(chartSpec, queryResults) {
  var columns = queryResults.columns;
  var values = queryResults.values;

  // Transpose: values is array of rows, each row is array of cell values
  var colData = {};
  columns.forEach(function(col, ci) {
    colData[col] = values.map(function(row) { return row[ci]; });
  });

  var type = chartSpec.type || 'bar';
  var xKey = chartSpec.x;
  var yKey = chartSpec.y;
  var colorKey = chartSpec.color;
  var title = chartSpec.title || '';

  var data = [];
  var layout = {
    title: title,
    autosize: true,
    margin: { l: 60, r: 20, t: 40, b: 80 },
    xaxis: { title: { text: xKey || '' } },
    yaxis: { title: { text: yKey || '' } },
  };

  if (type === 'table') {
    data = [{
      type: 'table',
      header: {
        values: columns,
        fill: { color: '#285858' },
        font: { color: 'white' },
      },
      cells: {
        values: columns.map(function(c) { return colData[c] || []; }),
      },
    }];

  } else if (type === 'pie') {
    var labels = colData[xKey] || colData[columns[0]] || [];
    var values = colData[yKey] || colData[columns[1]] || [];
    data = [{
      type: 'pie',
      labels: labels,
      values: values,
    }];

  } else if (type === 'histogram') {
    data = [{
      type: 'histogram',
      x: colData[xKey] || colData[columns[0]] || [],
    }];

  } else if (colorKey && colData[colorKey]) {
    // Grouped traces — one per unique color value
    var groups = [...new Set(colData[colorKey])];
    groups.forEach(function(grp) {
      var mask = colData[colorKey].map(function(v) { return v === grp; });
      var xVals = colData[xKey] ? colData[xKey].filter(function(_, i) { return mask[i]; }) : [];
      var yVals = colData[yKey] ? colData[yKey].filter(function(_, i) { return mask[i]; }) : [];

      data.push({
        type: type === 'scatter' ? 'scatter' : type,
        mode: type === 'scatter' ? 'markers' : (type === 'line' ? 'lines+markers' : undefined),
        name: String(grp),
        x: xVals,
        y: yVals,
      });
    });

  } else {
    // Single trace
    var xVals = colData[xKey] || colData[columns[0]] || [];
    var yVals = colData[yKey] || colData[columns[1]] || [];

    data = [{
      type: type === 'scatter' ? 'scatter' : type,
      mode: type === 'scatter' ? 'markers' : (type === 'line' ? 'lines+markers' : undefined),
      x: xVals,
      y: yVals,
    }];
  }

  return { data: data, layout: layout };
}

function buildMapFigure(chartSpec, queryResults, geojson) {
  var colData = {};
  queryResults.columns.forEach(function(col, ci) {
    colData[col] = queryResults.values.map(function(row) { return row[ci]; });
  });

  var geography = chartSpec.geography || 'towns';
  var cfg = GEO_CONFIG[geography] || GEO_CONFIG.towns;
  var geoIdCol = chartSpec.geo_id_col;
  var valueCol = chartSpec.value_col;

  var rawIds = colData[geoIdCol] || colData[queryResults.columns[0]] || [];
  var locations = rawIds.map(cfg.normalize);
  var zValues = colData[valueCol] || colData[queryResults.columns[1]] || [];

  // Build rich tooltip: include all non-geo, non-value columns as extra lines
  var extraCols = queryResults.columns.filter(function(c) {
    return c !== geoIdCol && c !== valueCol && c !== 'index' && c !== 'Unnamed: 0';
  });
  var customdata = rawIds.map(function(_, i) {
    return extraCols.map(function(c) { return colData[c] ? colData[c][i] : ''; });
  });
  var hoverLines = ['<b>%{location}</b>', (valueCol || 'value') + ': %{z:,.2f}'];
  extraCols.forEach(function(c, i) { hoverLines.push(c + ': %{customdata[' + i + ']}'); });

  return {
    data: [{
      type: 'choroplethmap',
      geojson: geojson,
      locations: locations,
      z: zValues,
      featureidkey: cfg.featureidkey,
      colorscale: 'YlOrRd',
      marker: { opacity: 0.7, line: { width: 0.5, color: 'white' } },
      customdata: customdata,
      hovertemplate: hoverLines.join('<br>') + '<extra></extra>',
      colorbar: { title: { text: valueCol || '' } },
    }],
    layout: {
      title: chartSpec.title || '',
      // center/zoom = MA default; fitbounds overrides when matched features exist
      map: {
        style: 'open-street-map',
        center: { lat: 42.4, lon: -71.8 },
        zoom: 7,
        fitbounds: 'locations',
      },
      margin: { r: 0, t: 40, l: 0, b: 0 },
      autosize: true,
    },
  };
}

function buildScatterMapFigure(chartSpec, queryResults) {
  var colData = {};
  queryResults.columns.forEach(function(col, ci) {
    colData[col] = queryResults.values.map(function(row) { return row[ci]; });
  });

  var latCol = chartSpec.lat_col;
  var lonCol = chartSpec.lon_col;
  var valueCol = chartSpec.value_col;

  var rawLat = colData[latCol] || [];
  var rawLon = colData[lonCol] || [];

  // Validate coordinates — filter out nulls and out-of-range values
  var validMask = rawLat.map(function(lat, i) {
    var lon = parseFloat(rawLon[i]);
    lat = parseFloat(lat);
    return !isNaN(lat) && !isNaN(lon) &&
           lat >= -90 && lat <= 90 &&
           lon >= -180 && lon <= 180;
  });

  var nTotal = rawLat.length;
  var nValid = validMask.filter(Boolean).length;

  function applyMask(arr) {
    return (arr || []).filter(function(_, i) { return validMask[i]; });
  }

  if (nValid === 0) {
    // No valid coordinates — fall back to a table
    console.warn('scatter_map: no valid coordinates found in columns', latCol, lonCol, '— falling back to table');
    return buildPlotlyFigure({ type: 'table' }, queryResults);
  }

  var trace = {
    type: 'scattermap',
    lat: applyMask(rawLat).map(Number),
    lon: applyMask(rawLon).map(Number),
    mode: 'markers',
    marker: { size: 8, color: '#285858' },
  };

  if (nValid < nTotal) {
    trace.name = nValid + ' of ' + nTotal + ' points (invalid coords filtered)';
  }

  // Rich tooltip: show all non-coordinate columns for each point
  var tooltipCols = queryResults.columns.filter(function(c) {
    return c !== latCol && c !== lonCol && c !== 'index' && c !== 'Unnamed: 0';
  });
  var maskedValues = applyMask(queryResults.values);
  trace.text = maskedValues.map(function(row) {
    var rowMap = {};
    queryResults.columns.forEach(function(col, ci) { rowMap[col] = row[ci]; });
    return tooltipCols.map(function(c) {
      var v = rowMap[c];
      return '<b>' + c + '</b>: ' + (v !== null && v !== undefined ? v : 'N/A');
    }).join('<br>');
  });
  trace.hovertemplate = '%{text}<extra></extra>';

  if (valueCol && colData[valueCol]) {
    var colorVals = applyMask(colData[valueCol]).map(Number);
    trace.marker.color = colorVals;
    trace.marker.colorscale = 'YlOrRd';
    trace.marker.showscale = true;
    trace.marker.colorbar = { title: { text: valueCol } };
  }

  return {
    data: [trace],
    layout: {
      title: chartSpec.title || '',
      map: {
        style: 'open-street-map',
        center: { lat: 42.4, lon: -71.8 },
        zoom: 7,
        fitbounds: 'locations',
      },
      margin: { r: 0, t: 40, l: 0, b: 0 },
      autosize: true,
    },
  };
}

// Async wrapper — handles GeoJSON loading for map types, sync for everything else
function renderChart(container, chartSpec, queryResults) {
  // Accept either a DOM element or a string ID
  var el = (typeof container === 'string') ? document.getElementById(container) : container;
  var type = chartSpec.type;

  if (type === 'map') {
    if (el) el.textContent = 'Loading map data…';
    return loadGeoJSON(chartSpec.geography || 'towns')
      .then(function(geojson) {
        var fig = buildMapFigure(chartSpec, queryResults, geojson);
        if (el) el.textContent = '';
        return Plotly.newPlot(el, fig.data, fig.layout, { responsive: false });
      })
      .catch(function(err) {
        if (el) el.textContent = 'Map failed to load: ' + err.message;
        throw err;
      });
  }

  if (type === 'scatter_map') {
    var fig = buildScatterMapFigure(chartSpec, queryResults);
    return Promise.resolve(Plotly.newPlot(el, fig.data, fig.layout, { responsive: false }));
  }

  var fig = buildPlotlyFigure(chartSpec, queryResults);
  return Promise.resolve(Plotly.newPlot(el, fig.data, fig.layout, { responsive: false }));
}

// ─── Artifact Tray System ─────────────────────────────────────────────────────

async function createArtifact(question, sql, queryResults, chartSpec, answerText) {
  STATE.artifactCounter++;
  var id = STATE.artifactCounter;

  ARTIFACT_STORE[id] = { question, sql, queryResults, chartSpec, answerText };

  var el = document.createElement('div');
  el.className = 'ai-artifact-card';
  el.id = 'artifact-' + id;
  el.setAttribute('data-artifact-id', id);

  var truncQ = question.length > 60 ? question.slice(0, 57) + '…' : question;

  el.innerHTML = [
    '<div class="ai-artifact-header">',
    '  <span class="ai-artifact-num">#' + id + '</span>',
    '  <span class="ai-artifact-title">' + escapeHTML(truncQ) + '</span>',
    '  <button class="ai-artifact-toggle" aria-expanded="true" title="Collapse">▲</button>',
    '  <button class="ai-artifact-fullscreen" title="Fullscreen chart">⛶</button>',
    '</div>',
    '<div class="ai-artifact-body" style="display:block">',
    '  <div class="ai-chart-area">',
    '    <img class="ai-chart-thumb" id="thumb-' + id + '" alt="Chart thumbnail" style="display:none" title="Click to open fullscreen">',
    '  </div>',
    '  <div class="ai-answer-text">' + escapeHTML(answerText || '') + '</div>',
    '  <div class="ai-sql-section">',
    '    <button class="ai-sql-toggle">Show SQL ▼</button>',
    '    <a class="ai-explorer-link" target="_blank" rel="noopener" href="' + escapeHTML(explorerLink(sql)) + '"' +
    ' title="Open this query in the Data Explorer to edit and re-run it. The Explorer uses DuckDB, so a few SQLite-only functions may need changing.">Open in Explorer ↗</a>',
    '    <pre class="ai-sql-block" style="display:none">' + escapeHTML(sql) + '</pre>',
    '  </div>',
    '  <div class="ai-data-section">',
    '    <span class="ai-data-controls">',
    '      <button class="ai-data-toggle">Show data ▼</button>',
    '      <button class="ai-csv-btn" style="display:none">⬇ CSV</button>',
    '      <button class="ai-data-fullscreen" style="display:none" title="Fullscreen table">⛶ Table</button>',
    '    </span>',
    '    <div class="ai-data-table-wrap" style="display:none"></div>',
    '  </div>',
    '</div>',
  ].join('');

  var list = document.getElementById('ai-artifact-list');
  document.getElementById('ai-artifact-empty').style.display = 'none';

  // Collapse all existing cards, then insert new one expanded
  collapseAllArtifacts();
  list.insertBefore(el, list.firstChild);

  el.querySelector('.ai-artifact-toggle').addEventListener('click', function() {
    toggleArtifact(el);
  });

  // Clicking the PNG thumbnail opens fullscreen interactive chart
  el.querySelector('.ai-chart-thumb').addEventListener('click', function() {
    var d = ARTIFACT_STORE[id];
    openFullscreen(id, d.chartSpec, d.queryResults);
  });

  // Clicking the header bar toggles the card open/closed
  el.querySelector('.ai-artifact-header').addEventListener('click', function(e) {
    // Don't trigger if a button inside the header was clicked
    if (e.target.closest('button')) return;
    toggleArtifact(el);
  });

  el.querySelector('.ai-sql-toggle').addEventListener('click', function() {
    var pre = el.querySelector('.ai-sql-block');
    var btn = el.querySelector('.ai-sql-toggle');
    var hidden = pre.style.display === 'none';
    pre.style.display = hidden ? 'block' : 'none';
    btn.innerHTML = hidden ? 'Hide SQL ▲' : 'Show SQL ▼';
  });

  el.querySelector('.ai-data-toggle').addEventListener('click', function() {
    var wrap = el.querySelector('.ai-data-table-wrap');
    var btn = el.querySelector('.ai-data-toggle');
    var csvBtn = el.querySelector('.ai-csv-btn');
    var fsBtn = el.querySelector('.ai-data-fullscreen');
    var hidden = wrap.style.display === 'none';
    if (hidden && !wrap.dataset.built) {
      wrap.innerHTML = buildDataTable(queryResults);
      wrap.dataset.built = '1';
    }
    wrap.style.display = hidden ? 'block' : 'none';
    csvBtn.style.display = hidden ? '' : 'none';
    fsBtn.style.display = hidden ? '' : 'none';
    btn.innerHTML = hidden ? 'Hide data ▲' : 'Show data ▼';
  });

  el.querySelector('.ai-csv-btn').addEventListener('click', function() {
    downloadCSV(queryResults, 'amend-query-' + id + '.csv');
  });
  el.querySelector('.ai-data-fullscreen').addEventListener('click', function() {
    openFullscreenTable(id, queryResults);
  });
  el.querySelector('.ai-artifact-fullscreen').addEventListener('click', function() {
    var d = ARTIFACT_STORE[id];
    openFullscreen(id, d.chartSpec, d.queryResults);
  });

  // Render chart into an off-screen div at full size, capture PNG, then discard
  var thumbEl = el.querySelector('.ai-chart-thumb');
  var offscreen = document.createElement('div');
  offscreen.style.cssText = 'position:fixed;left:-9999px;top:0;width:700px;height:340px;visibility:hidden';
  document.body.appendChild(offscreen);
  try {
    await renderChart(offscreen, chartSpec, queryResults);
    var imgData = await Plotly.toImage(offscreen, { format: 'png', width: 700, height: 300 });
    thumbEl.src = imgData;
    thumbEl.style.display = 'block';
  } catch (e) {
    // toImage failed (e.g. table trace or map) — fall back to a message
    thumbEl.alt = 'Preview unavailable — click ⛶ to view';
    thumbEl.style.display = 'block';
    thumbEl.style.minHeight = '40px';
  } finally {
    Plotly.purge(offscreen);
    document.body.removeChild(offscreen);
  }

  return id;
}

function collapseAllArtifacts() {
  document.querySelectorAll('.ai-artifact-card').forEach(function(card) {
    var body = card.querySelector('.ai-artifact-body');
    var btn = card.querySelector('.ai-artifact-toggle');
    body.style.display = 'none';
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '▼';
    btn.title = 'Expand';
  });
}

function toggleArtifact(el) {
  var body = el.querySelector('.ai-artifact-body');
  var btn = el.querySelector('.ai-artifact-toggle');
  var isCollapsed = body.style.display === 'none';
  body.style.display = isCollapsed ? 'block' : 'none';
  btn.setAttribute('aria-expanded', isCollapsed ? 'true' : 'false');
  btn.innerHTML = isCollapsed ? '▲' : '▼';
  btn.title = isCollapsed ? 'Collapse' : 'Expand';
  // Thumbnail is always shown in the card body — no inline Plotly re-render
}

function highlightArtifact(artifactId) {
  var el = document.getElementById('artifact-' + artifactId);
  if (!el) return;
  el.classList.remove('ai-highlight');
  void el.offsetWidth; // reflow to restart animation
  el.classList.add('ai-highlight');
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ─── Fullscreen Mode ─────────────────────────────────────────────────────────

function openFullscreenTable(_artifactId, queryResults) {
  var overlay = document.getElementById('ai-fullscreen-overlay');
  var inner = document.getElementById('ai-fullscreen-chart');
  inner.innerHTML = buildDataTable(queryResults);
  inner.style.overflow = 'auto';
  overlay.style.display = 'flex';
  function closeOverlay() {
    overlay.style.display = 'none';
    inner.innerHTML = '';
    inner.style.overflow = '';
  }
  document.getElementById('ai-fullscreen-close').onclick = closeOverlay;
  overlay.onclick = function(e) { if (e.target === overlay) closeOverlay(); };
}

function openFullscreen(artifactId, chartSpec, queryResults) {
  var overlay = document.getElementById('ai-fullscreen-overlay');
  var inner = document.getElementById('ai-fullscreen-chart');
  inner.innerHTML = '';
  var chartDiv = document.createElement('div');
  chartDiv.id = 'ai-fullscreen-chart-inner';
  chartDiv.style.width = '100%';
  chartDiv.style.height = '80vh';
  inner.appendChild(chartDiv);

  overlay.style.display = 'flex';

  renderChart('ai-fullscreen-chart-inner', chartSpec, queryResults);

  function closeOverlay() {
    overlay.style.display = 'none';
    Plotly.purge(chartDiv);
  }
  document.getElementById('ai-fullscreen-close').onclick = closeOverlay;
  overlay.onclick = function(e) { if (e.target === overlay) closeOverlay(); };
}

// ─── Chat Message System ─────────────────────────────────────────────────────

function renderMarkdown(text) {
  // Minimal safe markdown: bold, inline code, bullet lists, line breaks.
  // Escapes HTML first so LLM output can't inject tags.
  var escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Bold: **text**
  escaped = escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  // Inline code: `text`
  escaped = escaped.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Split into lines and wrap bullet lists in <ul>
  var lines = escaped.split('\n');
  var html = '';
  var inList = false;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var bulletMatch = line.match(/^[\s]*[-*]\s+(.*)/);
    if (bulletMatch) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += '<li>' + bulletMatch[1] + '</li>';
    } else {
      if (inList) { html += '</ul>'; inList = false; }
      html += (line.trim() === '' ? '<br>' : line + '<br>');
    }
  }
  if (inList) html += '</ul>';
  // Clean up trailing <br> sequences
  html = html.replace(/(<br>)+$/, '');
  return html;
}

function appendChatMessage(role, text, subtype, artifactId) {
  var log = document.getElementById('ai-chat-log');
  var div = document.createElement('div');
  div.className = 'ai-chat-msg ai-chat-msg--' + role;
  if (subtype) div.setAttribute('data-subtype', subtype);

  // Status and error messages are plain text; answers render markdown
  var useMarkdown = (subtype === 'answer' || (!subtype && role === 'assistant'));

  if (subtype === 'answer' && artifactId) {
    div.innerHTML = renderMarkdown(text) + ' ';
    var link = document.createElement('a');
    link.href = '#artifact-' + artifactId;
    link.textContent = '[Chart #' + artifactId + ']';
    link.className = 'ai-artifact-link';
    link.addEventListener('click', function(e) {
      e.preventDefault();
      var card = document.getElementById('artifact-' + artifactId);
      if (card) {
        var body = card.querySelector('.ai-artifact-body');
        if (body.style.display === 'none') toggleArtifact(card);
      }
      highlightArtifact(artifactId);
    });
    div.appendChild(link);
  } else if (useMarkdown) {
    div.innerHTML = renderMarkdown(text);
  } else {
    div.textContent = text;
  }

  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

// Visual SQL diagnostic: shows an attempt/error/success line plus (optionally)
// the SQL or error text in a monospace block, so retries and the final query are
// visible in the chat panel. kind ∈ {'attempt','error','success'}.
function appendSqlDiagnostic(title, body, kind) {
  var log = document.getElementById('ai-chat-log');
  var div = document.createElement('div');
  div.className = 'ai-chat-msg ai-chat-msg--assistant ai-diagnostic ai-diagnostic--' + (kind || 'attempt');
  div.setAttribute('data-subtype', 'diagnostic');
  var html = '<div class="ai-diag-title">' + escapeHTML(title) + '</div>';
  if (body) html += '<pre class="ai-sql-block">' + escapeHTML(body) + '</pre>';
  div.innerHTML = html;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

// Render SQL diagnostics after execution resolves.
//   attempts : [{sql, error}] in order (error null on the successful run)
//   finalSql : the SQL that succeeded, or null if every attempt failed
// If the query was never revised (one attempt), show a single block with the SQL
// that ran. If it was revised, show the final SQL plus a collapsed <details> of
// the earlier (failed) attempts, closed by default.
function renderSqlDiagnostics(attempts, finalSql) {
  var revised = attempts.length > 1;

  if (finalSql && !revised) {
    appendSqlDiagnostic('✓ SQL executed successfully', finalSql, 'success');
    return;
  }

  var earlier = finalSql ? attempts.slice(0, -1) : attempts;

  if (finalSql) {
    appendSqlDiagnostic(
      '✓ SQL executed successfully (after ' + earlier.length +
        ' revision' + (earlier.length === 1 ? '' : 's') + ')',
      finalSql, 'success'
    );
  } else {
    appendSqlDiagnostic(
      'Could not run a valid query after ' + attempts.length + ' attempts',
      attempts[attempts.length - 1].error, 'error'
    );
  }

  if (!earlier.length) return;

  var log = document.getElementById('ai-chat-log');
  var details = document.createElement('details');
  details.className = 'ai-chat-msg ai-chat-msg--assistant ai-diagnostic ai-diagnostic--attempt ai-diag-earlier';
  details.setAttribute('data-subtype', 'diagnostic');
  var summary = document.createElement('summary');
  summary.className = 'ai-diag-title';
  summary.textContent = 'Earlier attempt' + (earlier.length === 1 ? '' : 's') +
    ' (' + earlier.length + ')';
  details.appendChild(summary);
  earlier.forEach(function(a, i) {
    var t = document.createElement('div');
    t.className = 'ai-diag-title ai-diag-earlier-label';
    t.textContent = 'Attempt ' + (i + 1) + ' — failed';
    details.appendChild(t);
    var sqlPre = document.createElement('pre');
    sqlPre.className = 'ai-sql-block';
    sqlPre.textContent = a.sql;
    details.appendChild(sqlPre);
    if (a.error) {
      var errPre = document.createElement('pre');
      errPre.className = 'ai-sql-block';
      errPre.textContent = 'Error: ' + a.error;
      details.appendChild(errPre);
    }
  });
  log.appendChild(details);
  log.scrollTop = log.scrollHeight;
}

function updateLastStatus(text) {
  var log = document.getElementById('ai-chat-log');
  var statusMsgs = log.querySelectorAll('[data-subtype="status"]');
  if (statusMsgs.length > 0) {
    statusMsgs[statusMsgs.length - 1].textContent = text;
  }
}

function removeLastStatus() {
  var log = document.getElementById('ai-chat-log');
  var statusMsgs = log.querySelectorAll('[data-subtype="status"]');
  if (statusMsgs.length > 0) {
    statusMsgs[statusMsgs.length - 1].remove();
  }
}

// ─── Utility Functions ───────────────────────────────────────────────────────

function showChatError(msg) {
  var errEl = document.getElementById('ai-chat-error');
  errEl.textContent = msg;
  errEl.style.display = 'block';
  setTimeout(function() { errEl.style.display = 'none'; }, 8000);
}

function formatResultsForLLM(queryResults, maxRows) {
  var cols = queryResults.columns;
  var vals = queryResults.values.slice(0, maxRows);
  var header = cols.join('\t');
  var rows = vals.map(function(r) { return r.join('\t'); });
  return header + '\n' + rows.join('\n');
}

function buildDataTable(queryResults) {
  var cols = queryResults.columns;
  var rows = queryResults.values;
  var MAX_ROWS = 200;
  var shown = rows.slice(0, MAX_ROWS);
  var header = '<tr>' + cols.map(function(c) { return '<th>' + escapeHTML(c) + '</th>'; }).join('') + '</tr>';
  var body = shown.map(function(row) {
    return '<tr>' + row.map(function(v) {
      return '<td>' + escapeHTML(v !== null && v !== undefined ? String(v) : '') + '</td>';
    }).join('') + '</tr>';
  }).join('');
  var note = rows.length > MAX_ROWS
    ? '<p class="ai-data-note">Showing ' + MAX_ROWS + ' of ' + rows.length + ' rows. Download CSV for full data.</p>'
    : '';
  return note + '<table class="ai-data-table"><thead>' + header + '</thead><tbody>' + body + '</tbody></table>';
}

function downloadCSV(queryResults, filename) {
  var cols = queryResults.columns;
  var rows = queryResults.values;
  var escape = function(v) {
    var s = v !== null && v !== undefined ? String(v) : '';
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  };
  var csv = [cols.map(escape).join(',')]
    .concat(rows.map(function(r) { return r.map(escape).join(','); }))
    .join('\n');
  var blob = new Blob([csv], { type: 'text/csv' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Event Handling & Init ────────────────────────────────────────────────────

async function handleSubmit() {
  var questionEl = document.getElementById('ai-question');
  var question = questionEl.value.trim();
  if (!question) return;
  if (!STATE.dbReady) {
    showChatError('Please load the database first.');
    return;
  }

  var s = loadSettings();
  if (!s.apiKey) {
    showChatError('Please set your API key in API Settings.');
    return;
  }

  document.getElementById('ai-submit').disabled = true;
  questionEl.value = '';
  var startersEl = document.getElementById('ai-starters');
  if (startersEl) startersEl.style.display = 'none';

  appendChatMessage('user', question, 'question');

  try {
    await runAnalysis(question);
  } catch (err) {
    removeLastStatus();
    appendChatMessage('assistant', 'Error: ' + err.message, 'error');
    showChatError(err.message);
  } finally {
    document.getElementById('ai-submit').disabled = false;
    questionEl.focus();
  }
}

// Link to this query in the Data Explorer (docs/data/sql_demo.html), which reads #sql=<query>.
function explorerLink(sql) {
  return 'data/sql_demo.html#' + new URLSearchParams({ sql: String(sql || '') }).toString();
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', function() {
  console.log('[AMEND AI] build: ' + AI_BUILD);
  initWorker();
  populateSettingsUI();
  fetchSemanticContext();
  initDatabase();  // auto-load from IndexedDB cache if available

  // Open settings drawer automatically when no API key is saved
  if (!loadSettings().apiKey) {
    document.getElementById('ai-settings').setAttribute('open', '');
  }

  document.getElementById('ai-load-db').addEventListener('click', function() { loadDatabase(false); });
  document.getElementById('ai-refresh-db').addEventListener('click', function() { loadDatabase(true); });
  document.getElementById('ai-save-settings').addEventListener('click', saveSettings);
  document.getElementById('ai-provider').addEventListener('change', function() {
    updateModelUI(this.value);
  });

  var submitBtn = document.getElementById('ai-submit');
  var questionEl = document.getElementById('ai-question');

  // ?q=... (e.g. from the Data Explorer's "Ask AI about this table") fills in the question.
  var preset = new URLSearchParams(location.search).get('q');
  if (preset) {
    questionEl.value = preset.slice(0, 500);
    questionEl.focus();
    questionEl.setSelectionRange(questionEl.value.length, questionEl.value.length);
  }

  submitBtn.addEventListener('click', handleSubmit);
  questionEl.addEventListener('keydown', function(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  });

  // Starter question buttons
  document.querySelectorAll('.ai-starter-btn').forEach(function(btn) {
    btn.addEventListener('click', function() {
      questionEl.value = btn.textContent;
      var startersEl = document.getElementById('ai-starters');
      if (startersEl) startersEl.style.display = 'none';
      questionEl.focus();
      handleSubmit();
    });
  });
});

// CommonJS export of the pure, DOM-free helpers so they can be unit-tested with
// `node --test`. No effect in the browser (module is undefined there).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    explorerLink: explorerLink,
    parseJSON: parseJSON,
    extractFirstJSONObject: extractFirstJSONObject,
    normalizeGeneratedSql: normalizeGeneratedSql,
    buildStage1SystemPrompt: buildStage1SystemPrompt,
    parseSemanticContext: parseSemanticContext,
    formatCatalog: formatCatalog,
    validateTableSelection: validateTableSelection,
    missingTableFromError: missingTableFromError,
    loadSettings: loadSettings,
    buildTableSelectionPrompt: buildTableSelectionPrompt,
    _state: STATE,
  };
}
