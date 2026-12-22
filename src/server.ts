import 'dotenv/config';
import express from 'express';
import { errorHandler } from './errors.js';

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

const port = Number(process.env.PORT ?? 3000);
app.use(errorHandler);
app.listen(port, () => console.log(`API on :${port}`));