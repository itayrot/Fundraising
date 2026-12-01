import express from 'express';
import webhookRouter from './routes/webhook';
import paypalWebhookRouter from './routes/paypal-webhook';
import verifyStatusRouter from './routes/verify-status';
import healthRouter from './routes/health';

const app = express();

// Keep the raw body: PayPal webhook signatures are verified against the exact bytes sent
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  }),
);
app.use(express.urlencoded({ extended: true }));

app.use('/api/webhook', webhookRouter);
app.use('/api/webhook', paypalWebhookRouter);
app.use('/api/verify-status', verifyStatusRouter);
app.use('/api/health', healthRouter);

export default app;
