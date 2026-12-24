import { z } from "zod";

// Object schema initialization probes the Function constructor unless jitless
// is set. A caught EvalError still produces a violation under the SPA's CSP.
z.config({ jitless: true });
