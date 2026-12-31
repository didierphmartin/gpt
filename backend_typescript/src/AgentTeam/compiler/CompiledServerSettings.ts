import { trim, empty as phpEmpty } from './php';

/**
 * The MCP servers' private settings a compile documents in its README ("MCP server settings"). Only the editor can
 * read them (they sit in the servers' own folders), so it sends them with the compile request; the generators keep
 * them for PackageDocs. A secret's value never travels: clean() blanks it whatever the request says.
 * Ported from backend/src/AgentTeam/Services/CompiledServerSettings.php.
 */
export type ServerSetting = {
  name: string; nodes: string[];
  fields: Array<{ name: string; label: string; required: boolean; secret: boolean; value: string }>;
};

export class CompiledServerSettings {
  /** A request's server_settings in the shape PackageDocs.serverSettings reads; anything malformed is left out. */
  static clean(servers: unknown): ServerSetting[] {
    const out: ServerSetting[] = [];
    const list = (v: any): any[] => (v !== null && typeof v === 'object' ? Object.values(v) : []);
    for (const srv of list(servers)) {
      if (srv === null || typeof srv !== 'object' || typeof srv.name !== 'string' || trim(srv.name) === '') continue;
      const fields: ServerSetting['fields'] = [];
      for (const f of list(srv.fields)) {
        if (f === null || typeof f !== 'object' || typeof f.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(f.name)) continue;
        const secret = !phpEmpty(f.secret);
        const v = f.value;
        const scalar = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
        fields.push({
          name: f.name, label: typeof f.label === 'string' ? f.label : '', required: !phpEmpty(f.required), secret,
          value: !secret && scalar ? (v === true ? '1' : v === false ? '' : String(v)) : '',
        });
      }
      out.push({ name: trim(srv.name), nodes: list(srv.nodes).filter((n) => typeof n === 'string'), fields });
    }
    return out;
  }
}
