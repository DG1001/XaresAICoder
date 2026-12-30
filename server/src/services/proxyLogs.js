const runtime = require('./runtime');

// What mitmproxy (LLM Logging Proxy) and squid (Security Proxy) recorded for a
// workspace: LLM conversations, domains and requests, by the workspace's address.

// Header names whose values are credentials. Captures written before the
// mitmproxy addon redacted them still contain raw keys, so they are also
// redacted when read.
// 'token(?!s)' keeps rate-limit headers such as anthropic-ratelimit-tokens-remaining.
const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie)$|api[-_]?key|token(?!s)|secret|session/i;
const SENSITIVE_QUERY_PARAMS = new Set(['key', 'api_key', 'apikey', 'access_token', 'token']);

function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER_RE.test(name) ? '[REDACTED]' : value;
  }
  return out;
}

function redactUrl(url) {
  if (typeof url !== 'string' || !url.includes('?')) return url;
  try {
    const parsed = new URL(url);
    let changed = false;
    for (const name of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAMS.has(name.toLowerCase())) {
        parsed.searchParams.set(name, 'REDACTED');
        changed = true;
      }
    }
    return changed ? parsed.toString() : url;
  } catch {
    return url;
  }
}

function redactConversation(conv) {
  if (!conv || typeof conv !== 'object') return conv;
  conv.headers = redactHeaders(conv.headers);
  conv.url = redactUrl(conv.url);
  if (conv.response && typeof conv.response === 'object') {
    conv.response.headers = redactHeaders(conv.response.headers);
  }
  return conv;
}

// Agent tools resend the whole history with every request, so a single
// capture can be several MB (raw body and parsed messages both stored). The
// list view therefore gets a small summary per capture; the full capture is
// fetched one at a time (getLLMConversation).
function conversationText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function excerpt(text, max = 240) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function numberOrNull(...values) {
  for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function summarizeConversation(conv, file, size) {
  const req = (conv && conv.parsed_request) || {};
  const res = (conv && conv.parsed_response) || {};
  const messages = Array.isArray(req.messages) ? req.messages : [];
  // Agents feed screenshots back as user messages without text: take the
  // last user message that has text
  const userMessages = messages.filter(m => m && m.role === 'user');
  const userTexts = userMessages.map(m => conversationText(m.content)).filter(t => t.trim());
  const userHasImage = userMessages.some(m => Array.isArray(m.content)
    && m.content.some(p => p && /image/.test(p.type || '')));
  const u = res.usage || {};
  const input = numberOrNull(u.prompt_tokens, u.input_tokens);
  const output = numberOrNull(u.completion_tokens, u.output_tokens);
  const cached = numberOrNull(u.prompt_cache_hit_tokens, u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens, u.cache_read_input_tokens);
  let answer = '';
  if (Array.isArray(res.choices) && res.choices[0]) {
    const c = res.choices[0];
    answer = conversationText((c.message && c.message.content) || c.text);
  } else if (Array.isArray(res.content)) {
    answer = conversationText(res.content);
  }
  const summary = {
    _file: file,
    timestamp: conv.timestamp,
    method: conv.method,
    url: redactUrl(conv.url),
    model: req.model || res.model || null,
    status: numberOrNull(conv.response && conv.response.status_code),
    messageCount: messages.length,
    usage: input !== null || output !== null ? { input, output, cached } : null,
    size,
    lastUserMessage: userTexts.length ? excerpt(userTexts[userTexts.length - 1]) : (userHasImage ? '[image]' : ''),
    response: excerpt(answer)
  };
  if (Array.isArray(conv.websocket_messages)) {
    summary.websocketMessages = conv.websocket_messages.length;
    summary.inProgress = !!conv.in_progress;
  }
  return summary;
}

const CONVERSATIONS_DIR = '/var/log/mitmproxy/llm_conversations';
const DOMAINS_DIR = '/var/log/mitmproxy/domains';

class ProxyLogs {
  constructor() {
    // Capture summaries by "<ip>/<file>", valid while mtime and size match
    // (WebSocket captures are rewritten while the session runs)
    this.conversationSummaries = new Map();
  }

  // Output of a command in the mitmproxy container
  async readFromMitmproxy(argv) {
    return (await runtime.execInService('mitmproxy', argv)).stdout;
  }

  // Gives a new workspace a clean slate at its (possibly reused) IP: clears
  // recorded domains and archives captured LLM conversations left by an
  // earlier workspace. Non-fatal: logging must never block creation.
  async resetForWorkspace(projectId) {
    try {
      const ip = await runtime.getWorkspaceIPAddress(projectId);
      if (ip) await this.resetForIp(ip);
    } catch (e) {
      console.warn(`Could not reset proxy logs for ${projectId}: ${e.message}`);
    }
  }

  async resetForIp(ip) {
    await this.clearRecordedDomains(ip);
    await this.archiveLLMConversations(ip);
  }

  // Moves the conversations stored under an IP to llm_conversations/_archive/
  // (not served by the API) instead of deleting them: the IP may have been
  // released by a *stopped* workspace whose owner still wants its captures.
  async archiveLLMConversations(ipAddress) {
    let output;
    try {
      output = await this.readFromMitmproxy(['sh', '-c',
        `d=${CONVERSATIONS_DIR}; [ -d "$d/$1" ] || exit 0; ` +
        'mkdir -p "$d/_archive" && mv "$d/$1" "$d/_archive/$1-$(date -u +%Y%m%dT%H%M%SZ)" && echo archived',
        'sh', ipAddress]);
    } catch (error) {
      if (error.code === 'SERVICE_NOT_FOUND') return;
      throw error;
    }
    if (output.includes('archived')) {
      console.log(`Archived LLM conversations previously stored for IP ${ipAddress}`);
    }
  }

  /**
   * Get LLM conversations for workspace by IP address
   * Reads JSON conversation logs from mitmproxy logger
   */
  async getLLMConversationsForWorkspace(ipAddress, limit = 100, offset = 0, filters = {}) {
    try {
      // List JSON files in workspace directory, sorted by timestamp
      const output = await this.readFromMitmproxy(['bash', '-c',
        `find ${CONVERSATIONS_DIR}/${ipAddress} -name "*.json" -type f 2>/dev/null | sort -r | head -n ${limit + offset} | tail -n ${limit}`]);
      const files = output.trim().split('\n').filter(f => f);

      // Read and parse each file
      const conversations = [];
      for (const file of files) {
        const content = await this.readFromMitmproxy(['cat', file]);

        try {
          const conversation = redactConversation(JSON.parse(content));
          // File name (without .json) – needed to delete WebSocket captures,
          // whose file name differs from their timestamp.
          conversation._file = file.split('/').pop().replace(/\.json$/, '');

          // Apply filters if provided
          if (filters.model && conversation.parsed_request?.model !== filters.model) {
            continue;
          }
          if (filters.dateFrom && conversation.timestamp < filters.dateFrom) {
            continue;
          }
          if (filters.dateTo && conversation.timestamp > filters.dateTo) {
            continue;
          }

          conversations.push(conversation);
        } catch (parseError) {
          console.error(`Failed to parse ${file}:`, parseError);
        }
      }

      return conversations;

    } catch (error) {
      console.error('Error reading LLM conversations:', error);
      return [];
    }
  }

  /**
   * Summaries of a workspace's LLM captures, newest first:
   * { conversations: [summary], total, nextOffset }. Reads each capture once and keeps the
   * summary in memory until the file changes.
   */
  async getLLMConversationSummaries(ipAddress, limit = 50, offset = 0, filters = {}) {
    try {
      const dir = `/var/log/mitmproxy/llm_conversations/${ipAddress}`;
      const listing = await this.readFromMitmproxy(['sh', '-c',
        `find ${dir} -maxdepth 1 -name "*.json" -type f -printf "%f %T@ %s\\n" 2>/dev/null | sort -r`]);
      const entries = listing.trim().split('\n').filter(Boolean).map(line => {
        const [name, mtime, size] = line.split(' ');
        return { name, mtime, size: Number(size) };
      });
      const page = entries.slice(offset, offset + limit);
      const conversations = [];
      for (const entry of page) {
        const key = `${ipAddress}/${entry.name}`;
        const stamp = `${entry.mtime}:${entry.size}`;
        let cached = this.conversationSummaries.get(key);
        if (!cached || cached.stamp !== stamp) {
          const content = await this.readFromMitmproxy(['cat', `${dir}/${entry.name}`]);
          let summary;
          try {
            summary = summarizeConversation(JSON.parse(content), entry.name.replace(/\.json$/, ''), entry.size);
          } catch (parseError) {
            console.error(`Failed to parse ${key}:`, parseError.message);
            continue;
          }
          cached = { stamp, summary };
          this.conversationSummaries.set(key, cached);
          if (this.conversationSummaries.size > 5000) {
            this.conversationSummaries.delete(this.conversationSummaries.keys().next().value);
          }
        }
        const s = cached.summary;
        if (filters.model && s.model !== filters.model) continue;
        if (filters.dateFrom && s.timestamp < filters.dateFrom) continue;
        if (filters.dateTo && s.timestamp > filters.dateTo) continue;
        conversations.push(s);
      }
      // Skipped entries (unreadable, filtered) still count for the offset,
      // or the next page would repeat captures
      return { conversations, total: entries.length, nextOffset: offset + page.length };
    } catch (error) {
      console.error('Error reading LLM conversation summaries:', error);
      return { conversations: [], total: 0 };
    }
  }

  /**
   * One complete LLM capture (credentials redacted), or null if it does not
   * exist. `file` is the capture file name without .json (checked by the route).
   */
  async getLLMConversation(ipAddress, file) {
    const path = `${CONVERSATIONS_DIR}/${ipAddress}/${file}.json`;
    let content;
    try {
      content = await this.readFromMitmproxy(['sh', '-c', `test -f "$1" && cat "$1"`, 'sh', path]);
    } catch (error) {
      if (error.code === 'SERVICE_NOT_FOUND') return null;
      throw error;
    }
    if (!content.trim()) return null;
    const conversation = redactConversation(JSON.parse(content));
    conversation._file = file;
    return conversation;
  }

  forgetConversationSummaries(ipAddress, file = null) {
    const prefix = `${ipAddress}/`;
    for (const key of [...this.conversationSummaries.keys()]) {
      if (file ? key === `${prefix}${file}.json` : key.startsWith(prefix)) {
        this.conversationSummaries.delete(key);
      }
    }
  }

  /**
   * Get recorded domains for a workspace by IP address
   * Reads domain tracking JSON from mitmproxy logger
   */
  async getRecordedDomainsForWorkspace(ipAddress) {
    try {
      const output = await this.readFromMitmproxy(['cat', `${DOMAINS_DIR}/${ipAddress}.json`]);
      return output.trim() ? JSON.parse(output) : {};
    } catch (error) {
      console.error('Error reading recorded domains:', error);
      return {};
    }
  }

  /**
   * Categorize domains by known patterns for display
   */
  categorizeDomainsForDisplay(domains) {
    const categories = {
      'Package Managers': [],
      'AI APIs': [],
      'Documentation': [],
      'Version Control': [],
      'System': [],
      'Other': []
    };

    const patterns = {
      'Package Managers': [
        'pypi.org', 'pythonhosted.org', 'npmjs.org', 'npmjs.com', 'yarnpkg.com',
        'registry.npmjs.org', 'maven.org', 'maven.apache.org', 'repo.maven.apache.org',
        'dl.google.com', 'maven.google.com', 'jitpack.io', 'repo.spring.io',
        'rubygems.org', 'crates.io', 'pkg.go.dev', 'proxy.golang.org',
        'packagist.org', 'nuget.org', 'hex.pm', 'pub.dev',
        'open-vsx.org', 'openvsx.org', 'eclipsecontent.org'
      ],
      'AI APIs': [
        'openai.com', 'anthropic.com', 'googleapis.com', 'google.dev',
        'opencode.ai', 'huggingface.co', 'ollama.ai', 'ollama.com',
        'z.ai', 'api.z.ai', 'cohere.ai', 'mistral.ai',
        'githubcopilot.com', 'kilo.ai', 'cline.bot'
      ],
      'Documentation': [
        'docs.python.org', 'developer.mozilla.org', 'nodejs.org',
        'stackoverflow.com', 'stackexchange.com', 'readthedocs.io',
        'readthedocs.org', 'docs.rs', 'doc.rust-lang.org',
        'devdocs.io', 'w3schools.com'
      ],
      'Version Control': [
        'github.com', 'githubusercontent.com', 'gitlab.com', 'bitbucket.org',
        'forgejo', 'gitea.io', 'codeberg.org'
      ],
      'System': [
        'debian.org', 'ubuntu.com', 'nodesource.com', 'apache.org',
        'cloudflare.com', 'akamaihd.net', 'fastly.net'
      ]
    };

    for (const [domain, data] of Object.entries(domains)) {
      let categorized = false;
      for (const [category, domainPatterns] of Object.entries(patterns)) {
        if (domainPatterns.some(p => domain === p || domain.endsWith('.' + p))) {
          categories[category].push({ domain, ...data });
          categorized = true;
          break;
        }
      }
      if (!categorized) {
        categories['Other'].push({ domain, ...data });
      }
    }

    // Remove empty categories
    for (const key of Object.keys(categories)) {
      if (categories[key].length === 0) {
        delete categories[key];
      }
    }

    return categories;
  }

  /**
   * Delete all LLM conversations for a workspace
   */
  async deleteAllLLMConversations(ipAddress) {
    this.forgetConversationSummaries(ipAddress);
    try {
      await this.readFromMitmproxy(['rm', '-rf', `${CONVERSATIONS_DIR}/${ipAddress}`]);
      console.log(`Deleted all LLM conversations for IP ${ipAddress}`);
    } catch (error) {
      console.error('Error deleting all LLM conversations:', error);
      throw error;
    }
  }

  /**
   * Clear recorded domain data for a workspace IP
   */
  async clearRecordedDomains(ipAddress) {
    try {
      await this.readFromMitmproxy(['rm', '-f', `${DOMAINS_DIR}/${ipAddress}.json`]);
      console.log(`Cleared recorded domains for IP ${ipAddress}`);
    } catch (error) {
      if (error.code !== 'SERVICE_NOT_FOUND') console.error('Error clearing recorded domains:', error);
    }
  }

  /**
   * Delete a specific LLM conversation file
   */
  async deleteLLMConversation(ipAddress, timestamp) {
    this.forgetConversationSummaries(ipAddress, timestamp);
    try {
      const filename = `${timestamp}.json`;
      await this.readFromMitmproxy(['rm', '-f', `${CONVERSATIONS_DIR}/${ipAddress}/${filename}`]);
      console.log(`Deleted LLM conversation ${filename} for IP ${ipAddress}`);
    } catch (error) {
      console.error('Error deleting LLM conversation:', error);
      throw error;
    }
  }

  // Parse squid log format into structured data
  parseSquidLogs(logText) {
    // Squid log format: %ts.%03tu %6tr %>a %Ss/%03>Hs %<st %rm %ru %[un %Sh/%<a %mt
    // Example: 1638360000.123 100 172.30.0.3 TCP_MISS/200 1234 GET http://example.com/path - HIER_DIRECT/93.184.216.34 text/html
    return logText.split('\n')
      .filter(line => line.trim())
      .map(line => {
        const parts = line.split(/\s+/);
        if (parts.length < 7) {
          return {
            rawLine: line,
            timestamp: null,
            duration: null,
            clientIP: null,
            status: null,
            bytes: null,
            method: null,
            url: null
          };
        }
        return {
          timestamp: parts[0],
          duration: parts[1],
          clientIP: parts[2],
          status: parts[3],
          bytes: parts[4],
          method: parts[5],
          url: parts[6],
          rawLine: line
        };
      });
  }

  // Get squid logs filtered by workspace IP address
  // `since` (Date) hides lines from an earlier workspace that had this IP
  async getSquidLogsForWorkspace(ipAddress, lines = 50, since = null) {
    try {
      // Field 3 of the 'detailed' logformat is the client IP. Exact match, so
      // 172.30.0.1 does not also return 172.30.0.10–19 and 172.30.0.100+.
      // Field 1 is the epoch timestamp.
      const sinceEpoch = since ? Math.floor(new Date(since).getTime() / 1000) || 0 : 0;
      const { stdout } = await runtime.execInService('squid', ['sh', '-c',
        'tail -n 5000 /var/log/squid/access.log | awk -v ip="$1" -v since="$3" \'$3 == ip && $1 + 0 >= since + 0\' | tail -n "$2"',
        'sh', ipAddress, String(lines), String(sinceEpoch)]);
      return this.parseSquidLogs(stdout);
    } catch (error) {
      console.error('Error reading squid logs:', error);
      return [];
    }
  }
}

module.exports = new ProxyLogs();
