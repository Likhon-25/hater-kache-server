import express from "express";
import "dotenv/config";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";

import { verifyToken as verifyAccessToken } from "./jwt.js";

const app = express();
const PORT = process.env.PORT || 5000;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";
const STRIPE_API = "https://api.stripe.com/v1";

// middleware
app.use(express.json());
app.use(cors());

// MongoDB connection
const client = new MongoClient(
  `mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-yxqvwfs-shard-00-00.wwsee86.mongodb.net:27017,ac-yxqvwfs-shard-00-01.wwsee86.mongodb.net:27017,ac-yxqvwfs-shard-00-02.wwsee86.mongodb.net:27017/?ssl=true&replicaSet=atlas-11iv20-shard-0&authSource=admin`,
);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectClient = await connectToMongoDB();
const db = connectClient.db("haterKache");
const authUsers = db.collection("user");
const users = db.collection("users");
const services = db.collection("services");
const bookings = db.collection("bookings");
const payments = db.collection("payments");
const categories = db.collection("categories");

// Start with the default categories if the collection is still empty.
const DEFAULT_CATEGORIES = [
  "Air Conditioner",
  "Refrigerator",
  "Washing Machine",
  "Kitchen Appliance",
  "Electrical",
  "Plumbing",
  "Other",
];

if ((await categories.countDocuments()) === 0) {
  await categories.insertMany(
    DEFAULT_CATEGORIES.map((name) => ({ name, createdAt: new Date() })),
  );
}

/* -------------------------------------------------------------------------- */
/*                            Authentication guards                           */
/* -------------------------------------------------------------------------- */

const verifyToken = async (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");

  if (!token) {
    return res.status(401).send({ message: "Please sign in." });
  }

  let claims;
  try {
    claims = verifyAccessToken(token);
  } catch {
    return res.status(401).send({ message: "Invalid or expired token." });
  }

  const account = claims.sub && ObjectId.isValid(claims.sub)
    ? await authUsers.findOne({ _id: new ObjectId(claims.sub) })
    : claims.email
      ? await authUsers.findOne({ email: claims.email })
      : null;

  if (!account) {
    return res.status(401).send({ message: "Account not found." });
  }

  req.user = {
    id: String(account._id),
    email: account.email,
    name: account.name || "",
    role: account.role || "customer",
  };

  next();
};

function requireRole(role, label) {
  return (req, res, next) => {
    if (req.user?.role !== role) {
      return res
        .status(403)
        .send({ message: `${label} access is required for this action.` });
    }

    next();
  };
}

const verifyCustomer = requireRole("customer", "Customer");
const verifyTechnician = requireRole("technician", "Technician");
const verifyAdmin = requireRole("admin", "Admin");

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toObjectId(value) {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

async function stripeRequest(path, { method = "GET", body } = {}) {
  const key = process.env.STRIPE_SECRET_KEY;

  if (!key) {
    throw new Error("Stripe is not configured on the server.");
  }

  const response = await fetch(`${STRIPE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: body ? body.toString() : undefined,
    cache: "no-store",
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(payload?.error?.message || "Stripe request failed.");
  }

  return payload;
}

/* -------------------------------------------------------------------------- */
/*                                   Health                                   */
/* -------------------------------------------------------------------------- */

app.get("/", (req, res) => {
  res.send("Hater Kache server is running");
});

/* -------------------------------------------------------------------------- */
/*                             User / profile APIs                            */
/* -------------------------------------------------------------------------- */

// A signed-in user can update their own profile only. The email always comes
// from the verified token, never from the request body.
app.patch("/api/users/profile", verifyToken, async (req, res) => {
  const { name, phone, area, address, bio, image } = req.body || {};

  if (
    name === undefined &&
    phone === undefined &&
    area === undefined &&
    address === undefined &&
    bio === undefined &&
    image === undefined
  ) {
    return res.status(400).send({ message: "No fields to update." });
  }

  const update = { updatedAt: new Date() };

  if (name !== undefined) {
    if (!String(name).trim()) {
      return res.status(400).send({ message: "Name cannot be empty." });
    }

    update.name = String(name).trim();
  }

  if (phone !== undefined) {
    update.phone = String(phone).trim();
  }

  const locationValue = area !== undefined ? area : address;

  if (locationValue !== undefined) {
    update.area = String(locationValue).trim();
  }

  if (bio !== undefined) {
    update.bio = String(bio).trim();
  }

  if (image !== undefined && String(image).trim()) {
    update.image = String(image).trim();
  }

  const result = await authUsers.updateOne(
    { email: req.user.email },
    { $set: update },
  );

  // Keep the legacy "users" collection in sync when a record exists there.
  await users.updateOne({ email: req.user.email }, { $set: update });

  res.send({
    acknowledged: result.acknowledged,
    modifiedCount: result.modifiedCount,
    user: {
      id: req.user.id,
      email: req.user.email,
      name: update.name ?? req.user.name,
      role: req.user.role,
    },
  });
});

/* -------------------------------------------------------------------------- */
/*                                Admin APIs                                  */
/* -------------------------------------------------------------------------- */

// All registered accounts (BetterAuth "user" collection) for the admin panel.
app.get("/api/admin/users", verifyToken, verifyAdmin, async (req, res) => {
  const result = await authUsers
    .find({}, { projection: { emailVerified: 0 } })
    .sort({ createdAt: -1 })
    .toArray();

  res.send(result);
});

// Change another user's role. An admin cannot change their own role.
app.patch(
  "/api/admin/users/:id/role",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { role } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid user id." });
    }

    if (!["customer", "technician", "admin"].includes(role)) {
      return res
        .status(400)
        .send({ message: "Role must be customer, technician, or admin." });
    }

    const target = await authUsers.findOne({ _id: new ObjectId(id) });

    if (!target) {
      return res.status(404).send({ message: "User not found." });
    }

    if (target.email === req.user.email) {
      return res
        .status(403)
        .send({ message: "You cannot change your own role." });
    }

    const update = { role, updatedAt: new Date() };

    const result = await authUsers.updateOne(
      { _id: target._id },
      { $set: update },
    );

    await users.updateOne({ email: target.email }, { $set: update });

    res.send({
      acknowledged: result.acknowledged,
      modifiedCount: result.modifiedCount,
      user: { ...target, ...update, _id: target._id },
    });
  },
);

// Overview numbers for the admin dashboard.
app.get("/api/admin/stats", verifyToken, verifyAdmin, async (req, res) => {
  const totalUsers = await authUsers.countDocuments({});
  const totalTechnicians = await authUsers.countDocuments({
    role: "technician",
  });
  const pendingServices = await services.countDocuments({
    approvalStatus: "pending",
  });

  // Revenue numbers come straight from the payments collection.
  const paidRows = await payments.find({}).toArray();

  let totalRevenue = 0;
  const payingCustomers = new Set();
  const earningsByTechnician = {};

  for (const payment of paidRows) {
    totalRevenue += Number(payment.amount || 0);

    if (payment.customerEmail) {
      payingCustomers.add(payment.customerEmail);
    }

    const email = payment.technicianEmail || "unknown";
    const key = email.toLowerCase();

    if (!earningsByTechnician[key]) {
      earningsByTechnician[key] = {
        name: payment.technicianName || "Unknown technician",
        email,
        total: 0,
        payments: 0,
      };
    }

    earningsByTechnician[key].total += Number(payment.amount || 0);
    earningsByTechnician[key].payments += 1;
  }

  const technicianEarnings = Object.values(earningsByTechnician).sort(
    (a, b) => b.total - a.total,
  );

  res.send({
    totalUsers,
    totalTechnicians,
    pendingServices,
    totalRevenue: Math.round(totalRevenue * 100) / 100,
    totalPayments: paidRows.length,
    payingCustomers: payingCustomers.size,
    technicianEarnings,
  });
});

// Every service from every technician (admin panel), newest first.
app.get("/api/admin/services", verifyToken, verifyAdmin, async (req, res) => {
  const query = {};

  if (req.query.approvalStatus) {
    query.approvalStatus = String(req.query.approvalStatus);
  }

  const result = await services.find(query).sort({ createdAt: -1 }).toArray();
  res.send(result);
});

// Approve or reject a technician's service.
app.patch(
  "/api/admin/services/:id/approval",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { approvalStatus } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid service id." });
    }

    if (!["approved", "rejected", "pending"].includes(approvalStatus)) {
      return res.status(400).send({
        message: "Approval status must be approved, rejected, or pending.",
      });
    }

    const service = await services.findOne({ _id: new ObjectId(id) });

    if (!service) {
      return res.status(404).send({ message: "Service not found." });
    }

    const update = {
      approvalStatus,
      reviewedAt: new Date(),
      reviewedBy: req.user.email,
      updatedAt: new Date(),
    };

    const result = await services.updateOne(
      { _id: service._id },
      { $set: update },
    );

    res.send({
      acknowledged: result.acknowledged,
      modifiedCount: result.modifiedCount,
      service: { ...service, ...update },
    });
  },
);

// Every booking on the platform, newest first.
app.get("/api/admin/bookings", verifyToken, verifyAdmin, async (req, res) => {
  const result = await bookings.find({}).sort({ createdAt: -1 }).toArray();
  res.send(result);
});

// Every payment on the platform, newest first.
app.get("/api/admin/payments", verifyToken, verifyAdmin, async (req, res) => {
  const result = await payments.find({}).sort({ paidAt: -1 }).toArray();
  res.send(result);
});

/* -------------------------------------------------------------------------- */
/*                              Category APIs                                 */
/* -------------------------------------------------------------------------- */

// Public: every category, sorted by name. Used by the home page and filters.
app.get("/api/categories", async (req, res) => {
  const result = await categories.find({}).sort({ name: 1 }).toArray();
  res.send(result);
});

// Admin: add a new category. The name must be unique (ignoring case).
app.post("/api/categories", verifyToken, verifyAdmin, async (req, res) => {
  const name = String(req.body?.name || "").trim();

  if (!name) {
    return res.status(400).send({ message: "Category name is required." });
  }

  const existing = await categories.findOne({
    name: new RegExp(`^${escapeRegex(name)}$`, "i"),
  });

  if (existing) {
    return res.status(409).send({ message: "This category already exists." });
  }

  const category = { name, createdAt: new Date() };
  const result = await categories.insertOne(category);

  res.status(201).send({ ...category, _id: result.insertedId });
});

/* -------------------------------------------------------------------------- */
/*                               Service APIs                                 */
/* -------------------------------------------------------------------------- */

// Public listing: only admin-approved and currently available services.
app.get("/api/services", async (req, res) => {
  const query = { approvalStatus: "approved", isAvailable: true };

  // Server-side search by title or category.
  const search = String(req.query.search || "").trim();

  if (search) {
    const searchRegex = new RegExp(escapeRegex(search), "i");
    query.$or = [{ title: searchRegex }, { category: searchRegex }];
  }

  // Server-side category filter (also maps "AC" -> "Air Conditioner").
  const category = String(req.query.category || "").trim();

  if (category && category.toLowerCase() !== "all") {
    if (category.toLowerCase() === "ac") {
      query.category = { $in: ["AC", "Air Conditioner"] };
    } else {
      query.category = new RegExp(`^${escapeRegex(category)}$`, "i");
    }
  }

  // Server-side service mode filter.
  const serviceMode = String(req.query.serviceMode || "").trim();

  if (serviceMode && serviceMode.toLowerCase() !== "all") {
    query.serviceMode = serviceMode;
  }

  // Server-side sorting.
  let sortOption = { createdAt: -1 };

  if (req.query.sort === "price-asc") {
    sortOption = { basePrice: 1, createdAt: -1 };
  } else if (req.query.sort === "price-desc") {
    sortOption = { basePrice: -1, createdAt: -1 };
  }

  const result = await services.find(query).sort(sortOption).toArray();
  res.send(result);
});

// A technician's own services (including pending / unavailable ones).
app.get(
  "/api/services/technician",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const result = await services
      .find({ technicianEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    res.send(result);
  },
);

// Latest six approved + available services for the home page.
app.get("/api/services/latest", async (req, res) => {
  const result = await services
    .find({ approvalStatus: "approved", isAvailable: true })
    .sort({ createdAt: -1 })
    .limit(6)
    .toArray();

  res.send(result);
});

// Public single service. Unapproved or unavailable services are hidden.
app.get("/api/services/:id", async (req, res) => {
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  const service = await services.findOne({
    _id: new ObjectId(id),
    approvalStatus: "approved",
    isAvailable: true,
  });

  if (!service) {
    return res.status(404).send({ message: "Service not found." });
  }

  res.send(service);
});

// Create a service. Technician identity is taken from the token, and every new
// service starts as pending until an admin approves it.
app.post("/api/services", verifyToken, verifyTechnician, async (req, res) => {
  const {
    title,
    category,
    description,
    basePrice,
    estimatedDuration,
    serviceMode,
    serviceArea,
    serviceImage,
  } = req.body || {};

  const price = Number(basePrice);

  if (
    !String(title || "").trim() ||
    !String(category || "").trim() ||
    !String(description || "").trim()
  ) {
    return res
      .status(400)
      .send({ message: "Title, category, and description are required." });
  }

  if (!Number.isFinite(price) || price <= 0) {
    return res
      .status(400)
      .send({ message: "Base price must be a positive number." });
  }

  const service = {
    title: String(title).trim(),
    category: String(category).trim(),
    description: String(description).trim(),
    basePrice: price,
    estimatedDuration: String(estimatedDuration || "").trim(),
    serviceMode: String(serviceMode || "").trim(),
    serviceArea: String(serviceArea || "").trim(),
    serviceImage: String(serviceImage || "").trim(),
    technicianName: req.user.name,
    technicianEmail: req.user.email,
    approvalStatus: "pending",
    isAvailable: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const result = await services.insertOne(service);

  res.send({
    acknowledged: result.acknowledged,
    insertedId: result.insertedId,
  });
});

// Update one of the technician's own services. Ownership and approval fields
// cannot be changed through this endpoint.
app.patch(
  "/api/services/:id",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid service id." });
    }

    const service = await services.findOne({ _id: new ObjectId(id) });

    if (!service) {
      return res.status(404).send({ message: "Service not found." });
    }

    if (service.technicianEmail !== req.user.email) {
      return res
        .status(403)
        .send({ message: "You can only update your own services." });
    }

    const allowedFields = [
      "title",
      "category",
      "description",
      "basePrice",
      "estimatedDuration",
      "serviceMode",
      "serviceArea",
      "serviceImage",
      "isAvailable",
    ];

      const contentFields = [
      "title",
      "category",
      "description",
      "basePrice",
      "estimatedDuration",
      "serviceMode",
      "serviceArea",
      "serviceImage",
    ];

    const update = { updatedAt: new Date() };
    let contentChanged = false;

    for (const field of allowedFields) {
      if (req.body?.[field] !== undefined) {
        update[field] = req.body[field];

        if (contentFields.includes(field)) {
          contentChanged = true;
        }
      }
    }

    // Editing service details sends the listing back for admin review.
    // Availability-only toggles keep the current approval state.
    if (contentChanged) {
      update.approvalStatus = "pending";
      update.reviewedAt = null;
      update.reviewedBy = null;
  }

    if (update.basePrice !== undefined) {
      const price = Number(update.basePrice);

      if (!Number.isFinite(price) || price <= 0) {
        return res
          .status(400)
          .send({ message: "Base price must be a positive number." });
      }

      update.basePrice = price;
    }

    if (update.isAvailable !== undefined) {
      update.isAvailable = Boolean(update.isAvailable);
    }

    const result = await services.updateOne(
      { _id: service._id },
      { $set: update },
    );

    res.send(result);
  },
);

// Delete one of the technician's own services.
app.delete(
  "/api/services/:id",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid service id." });
    }

    const service = await services.findOne({ _id: new ObjectId(id) });

    if (!service) {
      return res.status(404).send({ message: "Service not found." });
    }

    if (service.technicianEmail !== req.user.email) {
      return res
        .status(403)
        .send({ message: "You can only delete your own services." });
    }

    const result = await services.deleteOne({ _id: service._id });
    res.send(result);
  },
);

/* -------------------------------------------------------------------------- */
/*                               Booking APIs                                 */
/* -------------------------------------------------------------------------- */

// Create a repair request. The customer identity always comes from the token.
app.post("/api/bookings", verifyToken, verifyCustomer, async (req, res) => {
  const {
    serviceId,
    customerPhone,
    address,
    preferredDate,
    problemDescription,
  } = req.body || {};

  if (!serviceId || !ObjectId.isValid(serviceId)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  const service = await services.findOne({ _id: new ObjectId(serviceId) });

  if (!service) {
    return res.status(404).send({ message: "Service not found." });
  }

  if (service.approvalStatus !== "approved" || service.isAvailable !== true) {
    return res
      .status(400)
      .send({ message: "This service is not available for repair requests." });
  }

  const name = String(req.user.name || "").trim();
  const email = req.user.email;
  const phone = String(customerPhone || "").trim();
  const serviceAddress = String(address || "").trim();
  const dateValue = String(preferredDate || "").trim();
  const problem = String(problemDescription || "").trim();

  if (!name) {
    return res
      .status(400)
      .send({ message: "Please add your name to your profile first." });
  }

  if (!phone) {
    return res.status(400).send({ message: "Phone number is required." });
  }

  if (!serviceAddress) {
    return res
      .status(400)
      .send({ message: "Service address is required." });
  }

  // Accept only YYYY-MM-DD dates that are today or later (local time).
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    "0",
  )}-${String(now.getDate()).padStart(2, "0")}`;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue) || dateValue < today) {
    return res
      .status(400)
      .send({ message: "Preferred date must be today or a future date." });
  }

  if (problem.length < 20) {
    return res
      .status(400)
      .send({ message: "Problem description must be at least 20 characters." });
  }

  // A customer can only have one active request per service.
  const activeBooking = await bookings.findOne({
    customerEmail: email,
    serviceId: String(service._id),
    status: { $in: ["requested", "accepted", "in-progress"] },
  });

  if (activeBooking) {
    return res.status(409).send({
      message: "You already have an active request for this service",
    });
  }

  const booking = {
    serviceId: String(service._id),
    serviceTitle: service.title,
    serviceImage: service.serviceImage,
    category: service.category,
    basePrice: service.basePrice,
    technicianName: service.technicianName,
    technicianEmail: service.technicianEmail,
    customerName: name,
    customerEmail: email,
    customerPhone: phone,
    address: serviceAddress,
    preferredDate: new Date(`${dateValue}T00:00:00.000Z`),
    problemDescription: problem,
    status: "requested",
    finalAmount: service.basePrice,
    paymentStatus: "unpaid",
    createdAt: new Date(),
  };

  const result = await bookings.insertOne(booking);
  res.send(result);
});

// The signed-in customer's own bookings. Any email in the URL is ignored.
app.get("/api/bookings/my", verifyToken, verifyCustomer, async (req, res) => {
  const query = { customerEmail: req.user.email };

  if (req.query.status) {
    query.status = String(req.query.status);
  }

  const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
  res.send(result);
});

// The signed-in technician's own requests. Any email in the URL is ignored.
app.get(
  "/api/bookings/technician",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const query = { technicianEmail: req.user.email };

    if (req.query.status) {
      query.status = String(req.query.status);
    }

    const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
  },
);

// A customer can cancel their own booking while it is still 'requested'.
app.patch(
  "/api/bookings/:id/cancel",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid booking id." });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(id) });

    if (!booking) {
      return res.status(404).send({ message: "Booking not found." });
    }

    if (booking.customerEmail !== req.user.email) {
      return res
        .status(403)
        .send({ message: "You can only cancel your own booking." });
    }

    if (booking.status !== "requested") {
      return res
        .status(409)
        .send({ message: "Only requested bookings can be cancelled." });
    }

    const result = await bookings.updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "cancelled" } },
    );

    res.send(result);
  },
);

// A technician can move their own request through the workflow.
// requested -> accepted / rejected
// accepted  -> in-progress
// in-progress -> completed (with a final amount)
app.patch(
  "/api/bookings/:id/status",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const { id } = req.params;
    const { status, finalAmount } = req.body || {};

    const allowedStatuses = [
      "accepted",
      "rejected",
      "in-progress",
      "completed",
    ];

    const validFrom = {
      accepted: ["requested"],
      rejected: ["requested"],
      "in-progress": ["accepted"],
      completed: ["in-progress"],
    };

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ message: "Invalid booking id." });
    }

    if (!allowedStatuses.includes(status)) {
      return res.status(400).send({ message: "Invalid status." });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(id) });

    if (!booking) {
      return res.status(404).send({ message: "Booking not found." });
    }

    if (booking.technicianEmail !== req.user.email) {
      return res
        .status(403)
        .send({ message: "You can only update your own requests." });
    }

    if (!validFrom[status].includes(booking.status)) {
      return res.status(409).send({
        message: `A booking that is "${booking.status}" cannot move to "${status}".`,
      });
    }

    const update = { status };

    if (status === "completed") {
      const amount = Number(finalAmount);

      if (!Number.isFinite(amount) || amount <= 0) {
        return res
          .status(400)
          .send({ message: "Final amount must be a positive number." });
      }

      update.finalAmount = amount;
    }

    const result = await bookings.updateOne(
      { _id: new ObjectId(id) },
      { $set: update },
    );

    res.send({
      ...result,
      status,
      finalAmount: update.finalAmount ?? booking.finalAmount,
    });
  },
);

/* -------------------------------------------------------------------------- */
/*                               Payment APIs                                 */
/* -------------------------------------------------------------------------- */

// The signed-in customer's own payments.
app.get("/api/payments/my", verifyToken, verifyCustomer, async (req, res) => {
  const result = await payments
    .find({ customerEmail: req.user.email })
    .sort({ paidAt: -1 })
    .toArray();

  res.send(result);
});

// Payments for jobs done by the signed-in technician.
app.get(
  "/api/payments/technician",
  verifyToken,
  verifyTechnician,
  async (req, res) => {
    const result = await payments
      .find({ technicianEmail: req.user.email })
      .sort({ paidAt: -1 })
      .toArray();

    res.send(result);
  },
);

// Start a Stripe Checkout session for one of the customer's completed,
// unpaid bookings.
app.post(
  "/api/payments/create-checkout-session",
  verifyToken,
  verifyCustomer,
  async (req, res) => {
    const { bookingId } = req.body || {};

    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return res.status(400).send({ message: "Invalid booking id." });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });

    if (!booking) {
      return res.status(404).send({ message: "Booking not found." });
    }

    if (booking.customerEmail !== req.user.email) {
      return res
        .status(403)
        .send({ message: "This booking belongs to a different customer." });
    }

    // Pay-after-service: only completed jobs can be paid.
    if (booking.status !== "completed") {
      return res
        .status(409)
        .send({ message: "Only completed bookings can be paid." });
    }

    if (booking.paymentStatus === "paid") {
      return res
        .status(409)
        .send({ message: "This booking has already been paid." });
    }

    const amount = Number(booking.finalAmount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).send({ message: "Invalid booking amount." });
    }

    const params = new URLSearchParams({
      mode: "payment",
      customer_email: req.user.email,
      client_reference_id: String(booking._id),
        "adaptive_pricing[enabled]": "false",
    success_url: `${CLIENT_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${CLIENT_URL}/dashboard/customer/bookings`,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(
        Math.round(amount * 100),
      ),
      "line_items[0][price_data][product_data][name]": `Hater Kache · ${
        booking.serviceTitle || "Repair service"
      }`,
      "line_items[0][price_data][product_data][description]": `Booking #${booking._id} — pay after service`,
      "metadata[projectName]": "FixMate",
      "metadata[bookingId]": String(booking._id),
      "metadata[customerEmail]": req.user.email,
      "payment_intent_data[metadata][projectName]": "FixMate",
      "payment_intent_data[metadata][bookingId]": String(booking._id),
      "payment_intent_data[metadata][customerEmail]": req.user.email,
    });

    const session = await stripeRequest("/checkout/sessions", {
      method: "POST",
      body: params,
    });

    res.send({ url: session.url, sessionId: session.id });
  },
);

// Record a Stripe payment after the success page confirms checkout. The Stripe
// session is verified again here so the record cannot be forged from the client.
app.post("/api/payments", verifyToken, verifyCustomer, async (req, res) => {
  const { bookingId, sessionId } = req.body || {};

  if (!bookingId || !ObjectId.isValid(bookingId)) {
    return res.status(400).send({ message: "Invalid booking id." });
  }

  if (!sessionId) {
    return res.status(400).send({ message: "Stripe session id is required." });
  }

  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });

  if (!booking) {
    return res.status(404).send({ message: "Booking not found." });
  }

  if (booking.customerEmail !== req.user.email) {
    return res
      .status(403)
      .send({ message: "This payment does not belong to your booking." });
  }

  const session = await stripeRequest(
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
  );

  if (session.payment_status !== "paid") {
    return res
      .status(409)
      .send({ message: "Stripe has not confirmed this payment yet." });
  }

  if (session.metadata?.projectName !== "FixMate") {
    return res
      .status(400)
      .send({ message: "This payment session is not a Hater Kache payment." });
  }

  if (session.metadata?.bookingId !== String(booking._id)) {
    return res
      .status(400)
      .send({ message: "This payment session does not match the booking." });
  }

  const sessionEmail =
    session.metadata?.customerEmail || session.customer_details?.email;

  if (sessionEmail && sessionEmail !== req.user.email) {
    return res
      .status(403)
      .send({ message: "This payment session belongs to another customer." });
  }

  // Duplicate payment protection: one payment record per booking.
  const existingPayment = await payments.findOne({ bookingId: String(booking._id) });

  if (existingPayment) {
    return res.send({
      acknowledged: true,
      duplicate: true,
      paymentId: existingPayment._id,
      serviceTitle: existingPayment.serviceTitle,
      amount: existingPayment.amount,
    });
  }

  if (booking.status !== "completed") {
    return res
      .status(409)
      .send({ message: "Only completed bookings can be paid." });
  }

  // Trust Stripe's total, not a client-supplied amount.
  const amount = Number(((session.amount_total ?? 0) / 100).toFixed(2));

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).send({ message: "Invalid payment amount." });
  }

  if (Math.abs(amount - Number(booking.finalAmount)) > 0.01) {
    return res
      .status(409)
      .send({ message: "Payment amount does not match the booking total." });
  }

  // Flip unpaid -> paid atomically so two concurrent requests cannot both win.
  const updateResult = await bookings.updateOne(
    { _id: booking._id, paymentStatus: "unpaid" },
    { $set: { paymentStatus: "paid" } },
  );

  if (updateResult.modifiedCount === 0) {
    const racedPayment = await payments.findOne({
      bookingId: String(booking._id),
    });

    if (racedPayment) {
      return res.send({
        acknowledged: true,
        duplicate: true,
        paymentId: racedPayment._id,
        serviceTitle: racedPayment.serviceTitle,
        amount: racedPayment.amount,
      });
    }

    return res
      .status(409)
      .send({ message: "This booking has already been paid." });
  }

  const paymentIntent = session.payment_intent;
  const transactionId =
    typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id || "";

  const payment = {
    bookingId: String(booking._id),
    serviceTitle: booking.serviceTitle,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    technicianName: booking.technicianName,
    technicianEmail: booking.technicianEmail,
    amount,
    currency: String(session.currency || "usd").toLowerCase(),
    transactionId: String(transactionId || ""),
    stripeSessionId: String(sessionId),
    paymentStatus: "paid",
    paidAt: new Date(),
    // Marks this record as a FixMate payment so FixMate earnings can be
    // totalled separately from other projects on the same Stripe account.
    projectName: "FixMate",
  };

  const insertResult = await payments.insertOne(payment);

  res.send({
    acknowledged: true,
    duplicate: false,
    paymentId: insertResult.insertedId,
    serviceTitle: payment.serviceTitle,
    amount: payment.amount,
  });
});

/* -------------------------------------------------------------------------- */
/*                                 Error handler                              */
/* -------------------------------------------------------------------------- */

app.use((err, req, res, next) => {
  console.error("Unhandled API error:", err?.message || err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(500).send({ message: "Internal server error." });
});

app.listen(PORT, () => {
  console.log(` Hater Kache server is running on port: ${PORT}`);
});

export default app;