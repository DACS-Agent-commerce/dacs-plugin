/* global registerAppTool, server -- the checker parses this file; nothing runs it */
import { sdk } from '@kynesyslabs/dacs-client'; registerAppTool(server, 'probe_app', {}, () => sdk); server.registerTool('probe_plain', {}, () => sdk);
