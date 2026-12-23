import {
  pgTable,
  uuid,
  text,
  boolean,
  timestamp,
  numeric,
  integer,
  pgEnum,
  pgSequence,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// Every table ends in .enableRLS(). The app connects as the owner, so RLS with
// no policies only locks out the public anon key. A table without it would make
// `drizzle-kit push` turn RLS off (lib/schema-push.test.ts checks this).

// ─── Enums ──────────────────────────────────────────────────────────────────

export const userRoleEnum = pgEnum("user_role", ["admin", "staff"]);

export const orderStatusEnum = pgEnum("order_status", [
  "Pending",
  "Designing",
  "Printing",
  "Sewing",
  "Ready for Pickup",
  "Completed",
]);

export const productTypeEnum = pgEnum("product_type", [
  "Tarpaulin",
  "T-Shirt",
  "Mug",
  "Jersey Upper",
  "Jersey Set",
  "Polo",
  "Chinese Collar",
  "Button Pins",
  "Other",
]);

// ─── Tables ─────────────────────────────────────────────────────────────────

/**
 * Profiles table — extends Supabase Auth users with a role.
 * `id` references auth.users(id) in Supabase.
 */
export const profiles = pgTable("profiles", {
  id: uuid("id").primaryKey(), // matches auth.users.id
  fullName: text("full_name").notNull(),
  role: userRoleEnum("role").notNull().default("staff"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  /** Set when an admin deactivates the account; they keep their history. */
  deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
}).enableRLS();

/**
 * Browsers (staff phones) that get push alerts for new web quotes, one row per
 * browser. The endpoint is the push service URL for that browser; p256dh and
 * auth are its keys for encrypting the message (lib/push/send.ts).
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("push_subscriptions_user_idx").on(t.userId)],
).enableRLS();

/**
 * One row per AI call in production (lib/ai/usage.ts): feature, the model that
 * answered, tokens, estimated cost and time. Counts only, never prompt or
 * answer text. Read by the admin's AI usage page.
 */
export const aiCalls = pgTable(
  "ai_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    feature: text("feature").notNull(),
    model: text("model").notNull(),
    ok: boolean("ok").notNull(),
    error: text("error"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    ms: integer("ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_calls_created_idx").on(t.createdAt)],
).enableRLS();

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  contactNumber: text("contact_number"),
  fbMessengerLink: text("fb_messenger_link"),
  email: text("email"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

/** Order numbers start at 1000 so they don't read like casual references. */
export const orderNumberSeq = pgSequence("order_number_seq", { startWith: 1000 });

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderNumber: integer("order_number").notNull().default(sql`nextval('order_number_seq')`),
  customerId: uuid("customer_id")
    .notNull()
    .references(() => customers.id, { onDelete: "restrict" }),
  title: text("title").notNull(),
  status: orderStatusEnum("status").notNull().default("Pending"),
  totalAmount: numeric("total_amount", { precision: 10, scale: 2 })
    .notNull()
    .default("0"),
  depositAmount: numeric("deposit_amount", { precision: 10, scale: 2 })
    .notNull()
    .default("0"),
  dueDate: timestamp("due_date", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  updatedBy: uuid("updated_by"),
  assignedTo: uuid("assigned_to"),
  /** Unguessable id for the customer's public /track page. */
  trackingToken: text("tracking_token")
    .notNull()
    .default(sql`replace(gen_random_uuid()::text, '-', '')`),
}, (t) => [
  // These already exist in the database (created by scripts/). Declared here
  // so `drizzle-kit push` sees them and never proposes dropping them; the
  // unique ones guard order numbers and tracking links.
  uniqueIndex("orders_order_number_unique").on(t.orderNumber),
  uniqueIndex("orders_tracking_token_idx").on(t.trackingToken),
  index("orders_status_idx").on(t.status).where(sql`deleted_at IS NULL`),
  index("orders_due_idx").on(t.dueDate).where(sql`deleted_at IS NULL`),
]).enableRLS();

/**
 * Every peso received against an order. `orders.deposit_amount` stays as the
 * running total so existing queries keep working; this table is the ledger
 * behind it (who took the money, how, and when).
 */
export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
    method: text("method").notNull().default("Cash"),
    reference: text("reference"),
    note: text("note"),
    receivedBy: uuid("received_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Set on the reversal entry written when a payment is voided. The
     * original row is never edited or deleted; a unique index allows one
     * reversal per payment.
     */
    voidsPaymentId: uuid("voids_payment_id"),
  },
  (t) => [
    index("payments_order_idx").on(t.orderId),
    index("payments_created_idx").on(t.createdAt),
    // Exists in the database; one reversal per payment (see voidsPaymentId).
    uniqueIndex("payments_voids_unique").on(t.voidsPaymentId).where(sql`voids_payment_id IS NOT NULL`),
  ],
).enableRLS();

/** Customer artwork and design proofs attached to an order. */
export const orderFiles = pgTable(
  "order_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    /** "attachment" (from the customer) or "proof" (made by the shop). */
    kind: text("kind").notNull().default("attachment"),
    url: text("url").notNull(),
    publicId: text("public_id"),
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    bytes: integer("bytes"),
    uploadedBy: uuid("uploaded_by"),
    /** When the customer approved this proof (recorded by staff). */
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedBy: uuid("approved_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("order_files_order_idx").on(t.orderId, t.createdAt),
    // Exists in the database; the same file isn't attached to an order twice.
    uniqueIndex("order_files_order_url_unique").on(t.orderId, t.url),
  ],
).enableRLS();

/** Price list entries staff can drop into an order item. */
export const pricePresets = pgTable(
  "price_presets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productType: productTypeEnum("product_type").notNull(),
    label: text("label").notNull(),
    /** "piece" prices are per item; "sqft" prices multiply by the size. */
    unit: text("unit").notNull().default("piece"),
    price: numeric("price", { precision: 10, scale: 2 }).notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("price_presets_product_idx").on(t.productType, t.sortOrder)],
).enableRLS();

/** Append-only activity log shown as the order timeline. */
export const orderEvents = pgTable(
  "order_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    message: text("message").notNull(),
    actorId: uuid("actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("order_events_order_idx").on(t.orderId, t.createdAt)],
).enableRLS();

export const orderItems = pgTable("order_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  productType: productTypeEnum("product_type").notNull(),
  description: text("description"),
  quantity: integer("quantity").notNull().default(1),
  dimensions: text("dimensions"),
  unitPrice: numeric("unit_price", { precision: 10, scale: 2 })
    .notNull()
    .default("0"),
}).enableRLS();

// ─── Relations ──────────────────────────────────────────────────────────────

export const customersRelations = relations(customers, ({ many }) => ({
  orders: many(orders),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
  customer: one(customers, {
    fields: [orders.customerId],
    references: [customers.id],
  }),
  items: many(orderItems),
  payments: many(payments),
  events: many(orderEvents),
  files: many(orderFiles),
}));

export const orderFilesRelations = relations(orderFiles, ({ one }) => ({
  order: one(orders, {
    fields: [orderFiles.orderId],
    references: [orders.id],
  }),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  order: one(orders, {
    fields: [payments.orderId],
    references: [orders.id],
  }),
}));

export const orderEventsRelations = relations(orderEvents, ({ one }) => ({
  order: one(orders, {
    fields: [orderEvents.orderId],
    references: [orders.id],
  }),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, {
    fields: [orderItems.orderId],
    references: [orders.id],
  }),
}));

// ─── Type Exports ───────────────────────────────────────────────────────────

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

export type Customer = typeof customers.$inferSelect;
export type NewCustomer = typeof customers.$inferInsert;

export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;

export type OrderItem = typeof orderItems.$inferSelect;
export type NewOrderItem = typeof orderItems.$inferInsert;

export const ORDER_STATUSES = [
  "Pending",
  "Designing",
  "Printing",
  "Sewing",
  "Ready for Pickup",
  "Completed",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PRODUCT_TYPES = [
  "Tarpaulin",
  "T-Shirt",
  "Mug",
  "Jersey Upper",
  "Jersey Set",
  "Polo",
  "Chinese Collar",
  "Button Pins",
  "Other",
] as const;

export type ProductType = (typeof PRODUCT_TYPES)[number];

export type Payment = typeof payments.$inferSelect;
export type OrderEvent = typeof orderEvents.$inferSelect;
export type OrderFile = typeof orderFiles.$inferSelect;
export type PricePreset = typeof pricePresets.$inferSelect;

export const PRICE_UNITS = ["piece", "sqft"] as const;
export type PriceUnit = (typeof PRICE_UNITS)[number];

/** "Adjustment" is reserved for corrections made through the order edit form. */
export const PAYMENT_METHODS = ["Cash", "GCash", "Bank transfer", "Maya", "Other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number] | "Adjustment";

export const ORDER_EVENT_TYPES = [
  "created",
  "status",
  "payment",
  "edit",
  "note",
  "assigned",
  "deleted",
  "restored",
  "file",
] as const;
export type OrderEventType = (typeof ORDER_EVENT_TYPES)[number];
