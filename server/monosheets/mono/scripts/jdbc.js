// ============================================================
//  Mono Scripts — Jdbc (Phase 4): PostgreSQL through the Mono server
//  ------------------------------------------------------------
//  The sandbox has no network; host.jdbc(op, args) asks the server, which
//  holds the connection for the length of the run (src/scriptRunner/pg.js).
//  Google's class and method names; columns are numbered from 1.
// ============================================================
const OID = { BOOL: 16, INT8: 20, INT2: 21, INT4: 23, OID: 26, FLOAT4: 700, FLOAT8: 701, NUMERIC: 1700, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184 };
const TYPE_NAME = { 16: 'bool', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 700: 'float4', 701: 'float8', 1043: 'varchar', 1082: 'date', 1114: 'timestamp', 1184: 'timestamptz', 1700: 'numeric', 114: 'json', 3802: 'jsonb', 2950: 'uuid' };

export function buildJdbc(host, fill, R) {
  const need = () => {
    if (R.readOnly) throw new Error('Jdbc cannot be used from a custom function.');
    if (!host.jdbc) throw new Error('Jdbc runs on the Mono server: use "On server", a server trigger or a web app.');
  };
  function resultSet(res) {
    let i = -1, nulled = false, closed = false;
    const col = (c) => {
      if (closed) throw new Error('The result set is closed.');
      if (i < 0 || i >= res.rows.length) throw new Error('No current row: call next() first.');
      const k = typeof c === 'number' ? c - 1 : res.fields.findIndex((f) => f.name.toLowerCase() === String(c).toLowerCase());
      if (!(k >= 0 && k < res.fields.length)) throw new Error('Invalid column: ' + c);
      const v = res.rows[i][k]; nulled = v == null; return { v, oid: res.fields[k].oid };
    };
    const num = (c) => { const { v } = col(c); return v == null ? 0 : Number(v); };
    const meta = fill({
      getColumnCount: () => res.fields.length,
      getColumnName: (n) => res.fields[n - 1].name, getColumnLabel: (n) => res.fields[n - 1].name,
      getColumnTypeName: (n) => TYPE_NAME[res.fields[n - 1].oid] || 'oid' + res.fields[n - 1].oid,
    }, 'JdbcResultSetMetaData', 'jdbc');
    const self = fill({
      next: () => { if (closed) throw new Error('The result set is closed.'); i += 1; return i < res.rows.length; },
      getRow: () => i + 1, isFirst: () => i === 0, isLast: () => i === res.rows.length - 1, isBeforeFirst: () => i < 0 && res.rows.length > 0, isAfterLast: () => i >= res.rows.length && res.rows.length > 0,
      beforeFirst: () => { i = -1; }, first: () => { i = 0; return res.rows.length > 0; }, last: () => { i = res.rows.length - 1; return res.rows.length > 0; }, absolute: (n) => { i = n - 1; return i >= 0 && i < res.rows.length; },
      getString: (c) => { const { v } = col(c); return v == null ? null : v; },
      getInt: (c) => Math.trunc(num(c)), getLong: (c) => Math.trunc(num(c)), getShort: (c) => Math.trunc(num(c)), getByte: (c) => Math.trunc(num(c)),
      getDouble: num, getFloat: num, getBigDecimal: num,
      getBoolean: (c) => { const { v } = col(c); return v === 't' || v === 'true' || v === '1'; },
      getDate: (c) => { const { v } = col(c); return v == null ? null : new Date(v.length === 10 ? v + 'T00:00:00Z' : v.replace(' ', 'T')); },
      getTimestamp: (c) => { const { v } = col(c); return v == null ? null : new Date(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(v) ? v.replace(' ', 'T') : v.replace(' ', 'T') + 'Z'); },
      getObject: (c) => {
        const { v, oid } = col(c); if (v == null) return null;
        if (oid === OID.BOOL) return v === 't';
        if ([OID.INT2, OID.INT4, OID.INT8, OID.OID, OID.FLOAT4, OID.FLOAT8, OID.NUMERIC].includes(oid)) return Number(v);
        if (oid === OID.DATE || oid === OID.TIMESTAMP || oid === OID.TIMESTAMPTZ) return self.getTimestamp(c);
        return v;
      },
      wasNull: () => nulled, getMetaData: () => meta, findColumn: (label) => { const k = res.fields.findIndex((f) => f.name.toLowerCase() === String(label).toLowerCase()); if (k < 0) throw new Error('Invalid column: ' + label); return k + 1; },
      close: () => { closed = true; }, isClosed: () => closed,
    }, 'JdbcResultSet', 'jdbc');
    return self;
  }
  function connection(id) {
    let closed = false, auto = true;
    const q = (sql, params) => { need(); if (closed) throw new Error('The connection is closed.'); return host.jdbc('query', { conn: id, sql: String(sql), params }); };
    const statement = () => {
      let last = null, open = true;
      const st = fill({
        executeQuery: (sql) => { const r = q(sql); last = r; return resultSet(r); },
        executeUpdate: (sql) => { const r = q(sql); last = r; return r.rowCount; },
        execute: (sql) => { const r = q(sql); last = r; return r.fields.length > 0; },
        getResultSet: () => (last && last.fields.length ? resultSet(last) : null), getUpdateCount: () => (last && !last.fields.length ? last.rowCount : -1),
        close: () => { open = false; }, isClosed: () => !open, getConnection: () => conn,
      }, 'JdbcStatement', 'jdbc');
      return st;
    };
    const prepared = (sql) => {
      const p = []; const batch = []; let last = null;
      const set = (i, v) => { if (!(i >= 1)) throw new Error('Invalid parameter index: ' + i); p[i - 1] = v; };
      const asText = (v) => (v == null ? null : v instanceof Date || Object.prototype.toString.call(v) === '[object Date]' ? v.toISOString() : typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v));
      const ps = fill({
        setString: (i, v) => set(i, v == null ? null : String(v)), setInt: (i, v) => set(i, Math.trunc(Number(v))), setLong: (i, v) => set(i, Math.trunc(Number(v))),
        setDouble: (i, v) => set(i, Number(v)), setFloat: (i, v) => set(i, Number(v)), setBigDecimal: (i, v) => set(i, Number(v)),
        setBoolean: (i, v) => set(i, !!v), setNull: (i) => set(i, null), setObject: (i, v) => set(i, v),
        setDate: (i, v) => set(i, v), setTimestamp: (i, v) => set(i, v), setTime: (i, v) => set(i, v),
        clearParameters: () => { p.length = 0; },
        executeQuery: () => { last = q(sql, p.map(asText)); return resultSet(last); },
        executeUpdate: () => { last = q(sql, p.map(asText)); return last.rowCount; },
        execute: () => { last = q(sql, p.map(asText)); return last.fields.length > 0; },
        addBatch: () => { batch.push(p.map(asText)); }, clearBatch: () => { batch.length = 0; },
        executeBatch: () => { const out = batch.map((args) => q(sql, args).rowCount); batch.length = 0; return out; },
        getResultSet: () => (last && last.fields.length ? resultSet(last) : null), getUpdateCount: () => (last && !last.fields.length ? last.rowCount : -1),
        close: () => {}, getConnection: () => conn,
      }, 'JdbcPreparedStatement', 'jdbc');
      return ps;
    };
    const conn = fill({
      createStatement: () => statement(), prepareStatement: (sql) => prepared(String(sql)),
      setAutoCommit: (on) => { const want = !!on; if (want === auto) return; q(want ? 'COMMIT' : 'BEGIN'); auto = want; },
      getAutoCommit: () => auto,
      commit: () => { if (auto) throw new Error('Cannot commit when autoCommit is enabled.'); q('COMMIT'); q('BEGIN'); },
      rollback: () => { if (auto) throw new Error('Cannot rollback when autoCommit is enabled.'); q('ROLLBACK'); q('BEGIN'); },
      close: () => { if (closed) return; if (!auto) q('ROLLBACK'); host.jdbc('close', { conn: id }); closed = true; },
      isClosed: () => closed, isValid: () => { if (closed) return false; try { q('SELECT 1'); return true; } catch { return false; } },
    }, 'JdbcConnection', 'jdbc');
    return conn;
  }
  return fill({
    getConnection: (url, a, b) => {
      need();
      const info = a && typeof a === 'object' ? a : { user: a, password: b };
      const id = host.jdbc('connect', { url: String(url), user: info.user == null ? null : String(info.user), password: info.password == null ? null : String(info.password) });
      return connection(id);
    },
    getCloudSqlConnection: () => { throw new Error('Jdbc.getCloudSqlConnection is for Google Cloud SQL; use getConnection with a jdbc:postgresql:// URL.'); },
  }, 'Jdbc', 'jdbc');
}
