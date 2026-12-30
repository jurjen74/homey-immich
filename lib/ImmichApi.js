'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

// Parsing a JSON body costs several times its size in heap; Homey apps get a
// small heap, so a larger response fails the call instead of crashing the app.
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

class ImmichApi {

  constructor({ url, apiKey }) {
    this._baseUrl = url.trim().replace(/\/$/, '');
    this._apiKey = apiKey.trim();
    this._lib = this._baseUrl.startsWith('https://') ? https : http;
    this._memoriesUseDateTime = false;
    this._assetUpdatesUsePut = false;
  }

  _request(method, path, { body, query } = {}) {
    let endpoint = `${this._baseUrl}/api${path}`;
    if (query) {
      const params = Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      if (params) endpoint += `?${params}`;
    }

    const bodyStr = body ? JSON.stringify(body) : null;
    const headers = {
      'x-api-key': this._apiKey,
      Accept: 'application/json',
    };
    if (bodyStr) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    return new Promise((resolve, reject) => {
      const req = this._lib.request(endpoint, { method, headers, timeout: 10000 }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            res.destroy();
            reject(new Error(`Response from ${path} too large`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(data ? JSON.parse(data) : {});
            } catch {
              resolve({});
            }
          } else {
            let msg = `HTTP ${res.statusCode}`;
            try {
              const p = JSON.parse(data); msg = p.message ?? p.error ?? msg;
            } catch { /* */ }
            const err = new Error(msg);
            err.status = res.statusCode;
            reject(err);
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(); reject(new Error('Request timed out'));
      });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  // Server
  getServerAbout() {
    return this._request('GET', '/server/about');
  }

  // Assets — createdAfter accepts Date or ISO string
  searchAssets({
    createdAfter, type, personIds, albumIds, page = 1, size = 100, order = 'asc', withPeople = true,
  } = {}) {
    const body = {
      page, size, order, withPeople,
    };
    if (createdAfter) body.createdAfter = createdAfter instanceof Date ? createdAfter.toISOString() : createdAfter;
    if (type) body.type = type;
    if (personIds?.length) body.personIds = personIds;
    if (albumIds?.length) body.albumIds = albumIds;
    return this._request('POST', '/search/metadata', { body });
  }

  // Memories — accepts a 'YYYY-MM-DD' date or a Date. The format Immich accepts
  // for `for` has changed between releases: 2.7.5 takes anything, 3.0.x only a
  // full ISO date-time, 3.1.0+ only a date. Send the date first, fall back to
  // the date-time form on a 400, and remember which one the server accepted.
  async getMemories(date) {
    const day = date instanceof Date ? date.toISOString().slice(0, 10) : date;
    const forms = [day, `${day}T00:00:00.000Z`];
    if (this._memoriesUseDateTime) forms.reverse();
    try {
      return await this._request('GET', '/memories', { query: { for: forms[0] } });
    } catch (err) {
      if (err.status !== 400) throw err;
      const res = await this._request('GET', '/memories', { query: { for: forms[1] } });
      this._memoriesUseDateTime = !this._memoriesUseDateTime;
      return res;
    }
  }

  // People
  getPeople({ page = 1, size = 500, withHidden = false } = {}) {
    return this._request('GET', '/people', { query: { page, size, withHidden } });
  }

  async getAllPeople() {
    const all = [];
    for (let page = 1; page <= 50; page++) {
      const res = await this.getPeople({ page, size: 500 });
      const items = res?.people ?? [];
      all.push(...items);
      if (!res?.hasNextPage || items.length < 500) break;
    }
    return all;
  }

  // Albums
  getAlbums() {
    return this._request('GET', '/albums');
  }

  addToAlbum(albumId, assetIds) {
    return this._request('PUT', `/albums/${albumId}/assets`, { body: { ids: assetIds } });
  }

  createAlbum(albumName) {
    return this._request('POST', '/albums', { body: { albumName } });
  }

  updateAssets(ids, updates) {
    return this._updateRequest('/assets', { ids, ...updates });
  }

  // Asset updates moved from PUT to PATCH: Immich 3.0 added PATCH, and 4.0
  // documents only PATCH while still accepting PUT. Immich 2.x only has PUT.
  // Send PATCH first, fall back to PUT when the route does not exist (404 or
  // 405), and remember that so later updates go straight to PUT.
  async _updateRequest(path, body) {
    if (!this._assetUpdatesUsePut) {
      try {
        return await this._request('PATCH', path, { body });
      } catch (err) {
        if (err.status !== 404 && err.status !== 405) throw err;
      }
    }
    const res = await this._request('PUT', path, { body });
    this._assetUpdatesUsePut = true;
    return res;
  }

  // Shared links — returns { key, ... }
  createSharedLink(assetIds) {
    return this._request('POST', '/shared-links', {
      body: {
        type: 'INDIVIDUAL', assetIds, allowDownload: true, showMetadata: true,
      },
    });
  }

  // Server stats & storage
  getServerStatistics() {
    return this._request('GET', '/server/statistics');
  }

  getServerStorage() {
    return this._request('GET', '/server/storage');
  }

  // Uses POST /search/random (returns a plain array of assets). The old
  // GET /assets/random was removed in Immich v3; /search/random is available
  // across all supported versions (2.7.5+).
  getRandomAssets(count = 1) {
    return this._request('POST', '/search/random', { body: { size: count } });
  }

  // The album response no longer embeds its `assets` array as of Immich v3, so
  // fetch an album's assets via metadata search (works on 2.7.5+). Paginated up
  // to 50 × 100 = 5000 assets.
  async getAlbumAssets(albumId) {
    const all = [];
    for (let page = 1; page <= 50; page++) {
      const res = await this.searchAssets({
        albumIds: [albumId], page, size: 100, withPeople: false,
      });
      const items = res?.assets?.items ?? [];
      // Keep only the fields callers use; full asset objects add up quickly
      // across thousands of album assets.
      all.push(...items.map((a) => ({
        id: a.id,
        type: a.type,
        originalFileName: a.originalFileName,
        fileCreatedAt: a.fileCreatedAt,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      })));
      if (items.length < 100) break;
    }
    return all;
  }

  getThumbnail(id, size = 'thumbnail') {
    const url = `${this._baseUrl}/api/assets/${encodeURIComponent(id)}/thumbnail?size=${encodeURIComponent(size)}`;
    const headers = { 'x-api-key': this._apiKey };
    return new Promise((resolve, reject) => {
      const req = this._lib.request(url, { method: 'GET', headers, timeout: 15000 }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const contentType = res.headers['content-type'] ?? 'image/jpeg';
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => resolve({ data: Buffer.concat(chunks), contentType }));
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(); reject(new Error('Thumbnail timed out'));
      });
      req.end();
    });
  }

  getThumbnailStream(id, size = 'preview') {
    return this._openStream(`/assets/${encodeURIComponent(id)}/thumbnail?size=${encodeURIComponent(size)}`);
  }

  // GET under /api that resolves with the raw response stream (2xx only).
  _openStream(path, timeout = 15000) {
    const url = `${this._baseUrl}/api${path}`;
    const headers = { 'x-api-key': this._apiKey };
    return new Promise((resolve, reject) => {
      const req = this._lib.request(url, { method: 'GET', headers, timeout }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        resolve(res);
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(); reject(new Error('Request timed out'));
      });
      req.end();
    });
  }

  // Uploads one file with a multipart POST /assets and resolves with
  // { id, status }, where status is 'created' or 'duplicate'. `stream` is piped
  // straight into the request (chunked transfer encoding), so the file is never
  // buffered in the app's heap. deviceAssetId and deviceId are required by
  // Immich 2.x and ignored by 3.x, so the same form works on every version.
  uploadAsset({
    stream, filename, contentType = 'application/octet-stream', fileCreatedAt, fileModifiedAt = fileCreatedAt,
  }) {
    const boundary = `----HomeyImmich${crypto.randomBytes(12).toString('hex')}`;
    const fields = {
      deviceAssetId: `homey-${crypto.randomBytes(12).toString('hex')}`,
      deviceId: 'homey',
      fileCreatedAt: fileCreatedAt.toISOString(),
      fileModifiedAt: fileModifiedAt.toISOString(),
    };
    const safeName = String(filename).replace(/[\r\n]/g, '').replace(/"/g, '%22');
    const safeType = String(contentType).replace(/[\r\n]/g, '');
    const head = [
      ...Object.entries(fields)
        .map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
      `--${boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="${safeName}"\r\n`,
      `Content-Type: ${safeType}\r\n\r\n`,
    ].join('');
    const tail = `\r\n--${boundary}--\r\n`;
    const headers = {
      'x-api-key': this._apiKey,
      Accept: 'application/json',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    };

    return new Promise((resolve, reject) => {
      let responded = false;
      const req = this._lib.request(`${this._baseUrl}/api/assets`, { method: 'POST', headers, timeout: 30000 }, (res) => {
        responded = true;
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed = {};
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch { /* */ }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
            return;
          }
          const detail = parsed?.message ?? parsed?.error;
          const err = new Error(detail ? [].concat(detail).join(', ') : `HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          reject(err);
        });
        // Only reached without an 'end': the connection dropped mid-response.
        res.on('close', () => reject(new Error(`HTTP ${res.statusCode}`)));
      });
      req.on('error', (err) => {
        if (typeof stream.destroy === 'function') stream.destroy();
        // A server that answers before reading the whole body (e.g. 401) closes
        // the socket; keep its answer rather than the resulting write error.
        if (!responded) reject(err);
      });
      req.on('timeout', () => req.destroy(new Error('Upload timed out')));
      stream.on('error', (err) => req.destroy(err));
      stream.on('end', () => req.end(tail));
      req.write(head);
      stream.pipe(req, { end: false });
    });
  }

  removeFromAlbum(albumId, assetIds) {
    return this._request('DELETE', `/albums/${albumId}/assets`, { body: { ids: assetIds } });
  }

  createAlbumSharedLink(albumId) {
    return this._request('POST', '/shared-links', {
      body: {
        type: 'ALBUM', albumId, allowDownload: true, showMetadata: true,
      },
    });
  }

  updateAsset(id, updates) {
    return this._updateRequest(`/assets/${id}`, updates);
  }

  // GET /duplicates has no pagination or count and returns every group with
  // full asset objects — tens of MB on a large library, enough to exhaust the
  // app's heap if parsed. Only the number of groups is needed, so count the
  // top-level array elements while streaming instead of buffering the body.
  async getDuplicateCount() {
    const res = await this._openStream('/duplicates', 30000);
    return new Promise((resolve, reject) => {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let count = 0;
      res.on('data', (chunk) => {
        for (const byte of chunk) {
          if (inString) {
            if (escaped) escaped = false;
            else if (byte === 0x5c) escaped = true; // backslash
            else if (byte === 0x22) inString = false; // quote
          } else if (byte === 0x22) {
            inString = true;
          } else if (byte === 0x7b || byte === 0x5b) { // { or [
            if (depth === 1) count++;
            depth++;
          } else if (byte === 0x7d || byte === 0x5d) { // } or ]
            depth--;
          }
        }
      });
      res.on('end', () => resolve(count));
      res.on('error', reject);
    });
  }

  getTrashCount() {
    return this._request('GET', '/assets/statistics', { query: { isTrashed: true } })
      .then((r) => r?.total ?? 0);
  }

  // Jobs
  triggerJob(jobId) {
    return this._request('PUT', `/jobs/${jobId}`, { body: { command: 'start', force: false } });
  }

}

module.exports = ImmichApi;
