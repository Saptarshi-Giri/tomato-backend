const J = 'application/json';
const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const body = (schema: object) => ({ required: true, content: { [J]: { schema } } });
const ok = (schema: object, description = 'OK') => ({ description, content: { [J]: { schema } } });
const err = (description: string) => ({ description, content: { [J]: { schema: ref('Error') } } });
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const secured = [{ bearerAuth: [] }];
const str = { type: 'string' }, num = { type: 'number' };

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Delivery API',
    version: '1.0.0',
    description:
      'Order, dispatch, live-tracking and support backend. Every error uses `{ "error": { "code", "message", "details?" } }`. ' +
      'Live tracking is Server-Sent Events: `GET /api/orders/{id}/track` (events: snapshot, status, location, eta).',
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: {
        type: 'object',
        properties: { error: { type: 'object', properties: { code: str, message: str, details: {} } } },
      },
      LatLng: { type: 'object', required: ['lat', 'lng'], properties: { lat: num, lng: num } },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: num,
          payment_status: { type: 'string', enum: ['PENDING', 'PAID'] },
          customer_id: str, restaurant_id: str, rider_id: { type: 'string', nullable: true },
          items: { type: 'array', items: { type: 'object', properties: { name: str, price: num, qty: { type: 'integer' } } } },
          dest: ref('LatLng'), created_at: str, updated_at: str,
        },
      },
      Actor: { type: 'object', properties: { id: str, token: str, capacity: { type: 'integer' } } },
    },
  },
  paths: {
    '/health': { get: { tags: ['System'], summary: 'Liveness', responses: { 200: ok({ type: 'object', properties: { status: str } }) } } },

    '/api/auth/register': {
      post: {
        tags: ['Auth'], summary: 'Register customer, restaurant (needs lat/lng) or rider',
        requestBody: body({
          type: 'object', required: ['name', 'email', 'password', 'role'],
          properties: {
            name: str, email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8 },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
            lat: num, lng: num, capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        }),
        responses: { 201: ok({ type: 'object', properties: { id: str, role: str, token: str } }, 'Created'), 400: err('Validation error'), 409: err('Email taken') },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'], summary: 'Login, returns a JWT',
        requestBody: body({ type: 'object', required: ['email', 'password'], properties: { email: str, password: str } }),
        responses: { 200: ok({ type: 'object', properties: { id: str, role: str, token: str } }), 401: err('Invalid credentials') },
      },
    },

    '/api/orders': {
      post: {
        tags: ['Orders'], summary: 'Create an order (idempotent)', security: secured,
        description: 'Repeating the same Idempotency-Key returns the original order with 200 instead of creating a new one.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: str }],
        requestBody: body({
          type: 'object', required: ['restaurant_id', 'items', 'dest'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            items: { type: 'array', minItems: 1, items: { type: 'object', required: ['name', 'price', 'qty'], properties: { name: str, price: num, qty: { type: 'integer' } } } },
            dest: ref('LatLng'),
          },
        }),
        responses: { 201: ok(ref('Order'), 'Created'), 200: ok(ref('Order'), 'Replay of an earlier request'), 400: err('Validation error'), 401: err('Unauthorized'), 403: err('Not a customer'), 404: err('Restaurant not found') },
      },
    },
    '/api/orders/{id}': {
      get: { tags: ['Orders'], summary: 'Get an order', security: secured, parameters: [idParam], responses: { 200: ok(ref('Order')), 404: err('Not found or not visible to caller') } },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], summary: 'Change order status (state machine)', security: secured, parameters: [idParam],
        description: 'PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED. Cancel allowed before PICKED_UP (customers only before READY). ACCEPTED requires payment.',
        requestBody: body({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } } }),
        responses: { 200: ok(ref('Order')), 403: err('Role not allowed'), 404: err('Not found'), 409: err('ILLEGAL_TRANSITION or PAYMENT_REQUIRED') },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'], summary: 'Live tracking (SSE)', security: secured, parameters: [idParam, { name: 'token', in: 'query', required: false, schema: str, description: 'JWT alternative to the Authorization header, for EventSource' }],
        description: 'Events: `snapshot` (on connect), `status`, `location` (rider ping + ETA), `eta` (every 15 s). Each data payload: order_id, status, rider_id, rider_location, eta_seconds, eta_at.',
        responses: { 200: { description: 'text/event-stream', content: { 'text/event-stream': { schema: str } } }, 401: err('Unauthorized'), 404: err('Not found') },
      },
    },

    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'], summary: 'Location ping (every ~5 s). Silent for 60 s means offline', security: secured, parameters: [idParam],
        requestBody: body(ref('LatLng')),
        responses: { 202: ok({ type: 'object', properties: { ok: { type: 'boolean' }, ts: num } }, 'Accepted'), 400: err('Validation error'), 403: err('Not your rider id') },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'], summary: 'Pending offers for this rider', security: secured, parameters: [idParam],
        responses: { 200: ok({ type: 'object', properties: { offers: { type: 'array', items: { type: 'object', properties: { offer_id: str, order_id: str } } } } }) },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'], summary: 'Accept an offer', security: secured,
        parameters: [idParam, { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        description: '409 codes: OFFER_EXPIRED (after 30 s), OFFER_NOT_PENDING, ORDER_UNAVAILABLE, CAPACITY_FULL.',
        responses: { 200: ok({ type: 'object', properties: { offer_id: str, order_id: str, status: str } }), 404: err('Offer not found'), 409: err('Cannot accept') },
      },
    },

    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Payment provider webhook (signed)',
        description: 'X-Signature: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Timestamp tolerance 5 min; events are deduplicated by `id`.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: str }],
        requestBody: body({
          type: 'object', required: ['id', 'type', 'data'],
          properties: { id: str, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: str, amount: num } } },
        }),
        responses: { 200: ok({ type: 'object', properties: { status: { type: 'string', enum: ['processed', 'duplicate', 'ignored'] } } }), 400: err('Bad payload or amount'), 401: err('Bad or stale signature'), 404: err('Order not found') },
      },
    },

    '/api/support/ask': {
      post: {
        tags: ['Support'], summary: 'AI support: "where is my order?", "why is it late?"', security: secured,
        description: 'Answers only from tool calls (get_order_status, get_rider_location, get_eta, get_order_timeline, classify_delay). Falls back to rules if the LLM is unavailable.',
        requestBody: body({ type: 'object', required: ['question'], properties: { question: { type: 'string', maxLength: 500 }, order_id: { type: 'string', format: 'uuid' } } }),
        responses: { 200: ok({ type: 'object', properties: { answer: str, order_id: str, source: { type: 'string', enum: ['llm', 'rules'] }, tool_calls: { type: 'array', items: {} }, facts: { type: 'object' } } }), 404: err('Order not found') },
      },
    },
    '/api/support/delays': {
      get: {
        tags: ['Support'], summary: 'Ops: delay reasons across active orders (admin)', security: secured,
        responses: { 200: ok({ type: 'object', properties: { checked: { type: 'integer' }, delayed: { type: 'integer' }, summary: { type: 'object' }, orders: { type: 'array', items: {} } } }), 403: err('Admin only') },
      },
    },

    '/api/eval/actors': {
      post: {
        tags: ['Test hooks'], summary: 'Create riders, restaurants and customers with tokens (needs ENABLE_EVAL_HOOKS=true)',
        requestBody: body({
          type: 'object', required: ['near'],
          properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: ref('LatLng'), rider_capacity: { type: 'integer', default: 2 } },
        }),
        responses: {
          201: ok({ type: 'object', properties: { riders: { type: 'array', items: ref('Actor') }, restaurants: { type: 'array', items: ref('Actor') }, customers: { type: 'array', items: ref('Actor') } } }),
          404: err('Hooks disabled'),
        },
      },
    },
  },
};