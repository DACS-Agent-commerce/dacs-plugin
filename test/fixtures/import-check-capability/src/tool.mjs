/* global registerAppTool, server -- the checker parses this file; nothing runs it */
import '@kynesyslabs/dacs-client'; registerAppTool(server, 'probe_app', {}, () => {}); server.registerTool('probe_plain', {}, () => {});
