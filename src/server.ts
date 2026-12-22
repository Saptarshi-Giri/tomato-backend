import 'dotenv/config';
import express from 'express';
import { errorHandler } from './errors.js';
import { authRouter } from './routes/auth.js';
import { evalRouter } from './routes/eval.js';
import { ordersRouter } from './routes/orders.js';

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

const port = Number(process.env.PORT ?? 3000);
app.use('/api/auth', authRouter);
app.use('/api/eval', evalRouter);
app.use('/api/orders', ordersRouter);
app.use(errorHandler);
app.listen(port, () => console.log(`API on :${port}`));