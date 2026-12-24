import 'dotenv/config';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler } from './errors.js';
import { authRouter } from './routes/auth.js';
import { evalRouter } from './routes/eval.js';
import { ordersRouter } from './routes/orders.js';
import { paymentsRouter } from './routes/payments.js';
import { ridersRouter } from './routes/riders.js';
import { startSweeper } from './locations.js';
import { startDispatchWorker, startDispatchSweeper } from './dispatch.js';
import { supportRouter } from './routes/support.js';
import { openapi } from './openapi.js';
import { rateLimit } from './rateLimit.js';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({
  verify: (req: any, _res, buf) => { req.rawBody = buf; },
}));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

const port = Number(process.env.PORT ?? 3000);
app.get('/openapi.json', (_req, res) => res.json(openapi));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.use('/api', rateLimit({
  name: 'api', limit: 1200, windowSec: 60,
  skip: r => r.path.startsWith('/payments/') || r.path.startsWith('/eval/'),
}));
app.use('/api/auth', authRouter);
app.use('/api/eval', evalRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/riders', ridersRouter);
app.use('/api/support', supportRouter);
app.use(errorHandler);
startSweeper(); 
startDispatchWorker(); 
startDispatchSweeper();
app.listen(port, () => console.log(`API on :${port}`));