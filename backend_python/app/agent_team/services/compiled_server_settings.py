"""Port of backend/src/AgentTeam/Services/CompiledServerSettings.php.

The MCP servers' private settings a compile documents in its README ("MCP server settings"). Only the editor can
read them (they sit in the servers' own folders), so it sends them with the compile request; the generators keep
them for PackageDocs. A secret's value never travels: clean() blanks it whatever the request says.
"""
from __future__ import annotations

import re

from app.agent_team.services.compiler_php import array_values
from app.support.phpcompat import php_empty, php_strval, php_trim


class CompiledServerSettings:
    """The trait: the server settings of one compile, set by the caller before generate*()."""

    _serverSettings: list = []

    def withServerSettings(self, servers):
        """The server settings the README documents (cleanServerSettings() shape)."""
        self._serverSettings = self.cleanServerSettings(servers)
        return self

    @staticmethod
    def cleanServerSettings(servers) -> list:
        """A request's server_settings in the shape PackageDocs.serverSettings reads; anything malformed is left out."""
        def items(v) -> list:
            return array_values(v) if isinstance(v, (dict, list)) else []

        out = []
        for srv in items(servers):
            if not isinstance(srv, dict) or not isinstance(srv.get('name'), str) or php_trim(srv['name']) == '':
                continue
            fields = []
            for f in items(srv.get('fields')):
                if (not isinstance(f, dict) or not isinstance(f.get('name'), str)
                        or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', f['name'])):
                    continue
                secret = not php_empty(f.get('secret'))
                value = f.get('value')
                fields.append({'name': f['name'], 'label': f['label'] if isinstance(f.get('label'), str) else '',
                               'required': not php_empty(f.get('required')), 'secret': secret,
                               'value': php_strval(value) if not secret and isinstance(value, (str, int, float, bool)) else ''})
            out.append({'name': php_trim(srv['name']), 'nodes': [n for n in items(srv.get('nodes')) if isinstance(n, str)],
                        'fields': fields})
        return out
