import express from "express";
import "dotenv/config";
import cors from "cors";

const app = express();
const PORT = process.env.PORT || 5000;

// middleware
app.use(express.json());
app.use(cors());

// MongoDB connection
import { MongoClient, ObjectId } from "mongodb";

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

app.get("/", (req, res) => {
  res.send("Hater Kache Server is running");
});

// All registered accounts (BetterAuth "user" collection) for the admin panel.
app.get("/users", async (req, res) => {
  const result = await authUsers
    .find({}, { projection: { emailVerified: 0 } })
    .sort({ createdAt: -1 })
    .toArray();
  res.send(result);
});

// Protected admin action: change another user's role.
// Only an admin can do this, and an admin cannot change their own role.
app.patch("/users/:id/role", async (req, res) => {
  const { id } = req.params;
  const { role, requesterEmail } = req.body || {};

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid user id." });
  }

  if (!["customer", "technician", "admin"].includes(role)) {
    return res
      .status(400)
      .send({ message: "Role must be customer, technician, or admin." });
  }

  if (!requesterEmail) {
    return res.status(401).send({ message: "Admin access required." });
  }

  const requester = await authUsers.findOne({ email: requesterEmail });

  if (!requester || requester.role !== "admin") {
    return res
      .status(403)
      .send({ message: "Only admins can change user roles." });
  }

  const target = await authUsers.findOne({ _id: new ObjectId(id) });

  if (!target) {
    return res.status(404).send({ message: "User not found." });
  }

  if (target.email === requesterEmail) {
    return res
      .status(403)
      .send({ message: "You cannot change your own role." });
  }

  const update = { role, updatedAt: new Date() };

  // BetterAuth reads the role from the "user" collection.
  const result = await authUsers.updateOne(
    { _id: target._id },
    { $set: update }
  );

  // Keep the legacy "users" collection in sync when a record exists there.
  await users.updateOne({ email: target.email }, { $set: update });

  res.send({
    acknowledged: result.acknowledged,
    modifiedCount: result.modifiedCount,
    user: { ...target, ...update, _id: target._id },
  });
});

// Overview numbers for the admin dashboard.
app.get("/stats", async (req, res) => {
  const totalUsers = await authUsers.countDocuments({});
  const totalTechnicians = await authUsers.countDocuments({
    role: "technician",
  });
  const pendingServices = await services.countDocuments({
    approvalStatus: "pending",
  });

  res.send({ totalUsers, totalTechnicians, pendingServices });
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Services Related API

app.get("/services", async (req, res) => {
  const query = {};

  if (req.query.servicesType) {
    query.servicesType = req.query.servicesType;
  }

  if (req.query.technicianEmail) {
    query.technicianEmail = req.query.technicianEmail;
  }

  // Public pages can request only the services customers should see.
  if (req.query.available === "true") {
    query.isAvailable = true;
  }

  if (req.query.approvalStatus) {
    query.approvalStatus = req.query.approvalStatus;
  }

  // Server-side search by title or category
  const search = String(req.query.search || "").trim();
  if (search) {
    const searchRegex = new RegExp(escapeRegex(search), "i");
    query.$or = [{ title: searchRegex }, { category: searchRegex }];
  }

  // Server-side category filter (also maps "AC" -> "Air Conditioner")
  const category = String(req.query.category || "").trim();
  if (category && category.toLowerCase() !== "all") {
    if (category.toLowerCase() === "ac") {
      query.category = { $in: ["AC", "Air Conditioner"] };
    } else {
      query.category = new RegExp(`^${escapeRegex(category)}$`, "i");
    }
  }

  // Server-side service mode filter
  const serviceMode = String(req.query.serviceMode || "").trim();
  if (serviceMode && serviceMode.toLowerCase() !== "all") {
    query.serviceMode = serviceMode;
  }

  // Server-side sorting
  let sortOption = { createdAt: -1 };
  if (req.query.sort === "price-asc") {
    sortOption = { basePrice: 1, createdAt: -1 };
  } else if (req.query.sort === "price-desc") {
    sortOption = { basePrice: -1, createdAt: -1 };
  }

  const result = await services.find(query).sort(sortOption).toArray();
  res.send(result);
});

// Single service (used by the service details page)
app.get("/services/:id", async (req, res) => {
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  const service = await services.findOne({ _id: new ObjectId(id) });

  if (!service) {
    return res.status(404).send({ message: "Service not found." });
  }

  res.send(service);
});

app.post("/services", async (req, res) => {
  const service = req.body;
  const result = await services.insertOne(service);
  res.send(result);
});

app.patch("/services/:id", async (req, res) => {
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  // Never allow the MongoDB _id to be replaced.
  const { _id, ...updatedService } = req.body;

  const result = await services.updateOne(
    { _id: new ObjectId(id) },
    { $set: updatedService },
  );
  res.send(result);
});

app.delete("/services/:id", async (req, res) => {
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  const result = await services.deleteOne({ _id: new ObjectId(id) });
  res.send(result);
});

// Protected admin action: approve or reject a technician's service.
app.patch("/services/:id/approval", async (req, res) => {
  const { id } = req.params;
  const { approvalStatus, requesterEmail } = req.body || {};

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid service id." });
  }

  if (!["approved", "rejected", "pending"].includes(approvalStatus)) {
    return res
      .status(400)
      .send({ message: "Approval status must be approved, rejected, or pending." });
  }

  if (!requesterEmail) {
    return res.status(401).send({ message: "Admin access required." });
  }

  const requester = await authUsers.findOne({ email: requesterEmail });

  if (!requester || requester.role !== "admin") {
    return res
      .status(403)
      .send({ message: "Only admins can review services." });
  }

  const service = await services.findOne({ _id: new ObjectId(id) });

  if (!service) {
    return res.status(404).send({ message: "Service not found." });
  }

  // Rejected services are hidden from customers automatically because the
  // public listing only returns approved + available services.
  const update = {
    approvalStatus,
    reviewedAt: new Date(),
    reviewedBy: requesterEmail,
    updatedAt: new Date(),
  };

  const result = await services.updateOne(
    { _id: service._id },
    { $set: update }
  );

  res.send({
    acknowledged: result.acknowledged,
    modifiedCount: result.modifiedCount,
    service: { ...service, ...update },
  });
});


// Bookings Related API
app.post("/bookings", async (req, res) => {
  const {
    serviceId,
    customerName,
    customerEmail,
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

  const name = String(customerName || "").trim();
  const email = String(customerEmail || "").trim();
  const phone = String(customerPhone || "").trim();
  const serviceAddress = String(address || "").trim();
  const dateValue = String(preferredDate || "").trim();
  const problem = String(problemDescription || "").trim();

  if (!name || !email) {
    return res
      .status(400)
      .send({ message: "Customer name and email are required." });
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
    "0"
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

// Bookings for the logged-in customer (also supports technicianEmail/status).
app.get("/bookings", async (req, res) => {
  const query = {};

  if (req.query.bookingId) {
    if (!ObjectId.isValid(req.query.bookingId)) {
      return res.status(400).send({ message: "Invalid booking id." });
    }

    query._id = new ObjectId(req.query.bookingId);
  }

  if (req.query.customerEmail) {
    query.customerEmail = req.query.customerEmail;
  }

  if (req.query.technicianEmail) {
    query.technicianEmail = req.query.technicianEmail;
  }

  if (req.query.status) {
    query.status = req.query.status;
  }

  const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
  res.send(result);
});

// A customer can cancel their own booking while it is still 'requested'.
app.patch("/bookings/:id/cancel", async (req, res) => {
  const { id } = req.params;
  const { customerEmail } = req.body || {};

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid booking id." });
  }

  const booking = await bookings.findOne({ _id: new ObjectId(id) });

  if (!booking) {
    return res.status(404).send({ message: "Booking not found." });
  }

  if (!customerEmail || booking.customerEmail !== customerEmail) {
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
    { $set: { status: "cancelled" } }
  );

  res.send(result);
});

// A technician can move their own request through the workflow.
// requested -> accepted / rejected
// accepted  -> in-progress
// in-progress -> completed (with a final amount)
app.patch("/bookings/:id/status", async (req, res) => {
  const { id } = req.params;
  const { technicianEmail, status, finalAmount } = req.body || {};

  const allowedStatuses = ["accepted", "rejected", "in-progress", "completed"];

  const validFrom = {
    accepted: ["requested"],
    rejected: ["requested"],
    "in-progress": ["accepted"],
    completed: ["in-progress"],
  };

  if (!ObjectId.isValid(id)) {
    return res.status(400).send({ message: "Invalid booking id." });
  }

  if (!technicianEmail) {
    return res.status(400).send({ message: "Technician email is required." });
  }

  if (!allowedStatuses.includes(status)) {
    return res.status(400).send({ message: "Invalid status." });
  }

  const booking = await bookings.findOne({ _id: new ObjectId(id) });

  if (!booking) {
    return res.status(404).send({ message: "Booking not found." });
  }

  if (booking.technicianEmail !== technicianEmail) {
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
    { $set: update }
  );

  res.send({
    ...result,
    status,
    finalAmount: update.finalAmount ?? booking.finalAmount,
  });
});

// Payment history for the logged-in customer or technician.
app.get("/payments", async (req, res) => {
  const query = {};

  if (req.query.customerEmail) {
    query.customerEmail = req.query.customerEmail;
  }

  if (req.query.technicianEmail) {
    query.technicianEmail = req.query.technicianEmail;
  }

  const result = await payments.find(query).sort({ paidAt: -1 }).toArray();
  res.send(result);
});

// Record a verified Stripe payment for a completed booking.
// The Next.js success page verifies the Checkout Session with Stripe first,
// then posts the verified details here.
app.post("/payments", async (req, res) => {
  const { bookingId, customerEmail, sessionId, transactionId, amount, currency } =
    req.body || {};

  if (!bookingId || !ObjectId.isValid(bookingId)) {
    return res.status(400).send({ message: "Invalid booking id." });
  }

  if (!sessionId) {
    return res.status(400).send({ message: "Stripe session id is required." });
  }

  if (!customerEmail) {
    return res.status(400).send({ message: "Customer email is required." });
  }

  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });

  if (!booking) {
    return res.status(404).send({ message: "Booking not found." });
  }

  if (booking.customerEmail !== customerEmail) {
    return res
      .status(403)
      .send({ message: "This payment does not belong to the booking's customer." });
  }

  // Pay-after-service: only completed jobs can be paid.
  if (booking.status !== "completed") {
    return res
      .status(409)
      .send({ message: "Only completed bookings can be paid." });
  }

  // Duplicate payment protection: one payment record per booking.
  const existingPayment = await payments.findOne({ bookingId });

  if (existingPayment) {
    return res.send({
      acknowledged: true,
      duplicate: true,
      paymentId: existingPayment._id,
      serviceTitle: existingPayment.serviceTitle,
      amount: existingPayment.amount,
    });
  }

  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res
      .status(400)
      .send({ message: "Payment amount must be a positive number." });
  }

  // The charged amount must match the final amount set by the technician.
  if (Math.abs(numericAmount - Number(booking.finalAmount)) > 0.01) {
    return res
      .status(409)
      .send({ message: "Payment amount does not match the booking total." });
  }

  // Flip unpaid -> paid atomically so two concurrent requests cannot both win.
  const updateResult = await bookings.updateOne(
    { _id: new ObjectId(bookingId), paymentStatus: "unpaid" },
    { $set: { paymentStatus: "paid" } }
  );

  if (updateResult.modifiedCount === 0) {
    const racedPayment = await payments.findOne({ bookingId });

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

  const payment = {
    bookingId,
    serviceTitle: booking.serviceTitle,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    technicianName: booking.technicianName,
    technicianEmail: booking.technicianEmail,
    amount: numericAmount,
    currency: String(currency || "usd").toLowerCase(),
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

// Update user profile (name, phone, area/address, bio, profile photo)
app.patch("/api/profile", async (req, res) => {
  const { email, name, phone, area, address, bio, image } = req.body || {};

  if (!email) {
    return res.status(400).send({ message: "Email is required." });
  }

  if (
    !name &&
    phone === undefined &&
    area === undefined &&
    address === undefined &&
    bio === undefined &&
    image === undefined
  ) {
    return res.status(400).send({ message: "No fields to update." });
  }

  const update = { updatedAt: new Date() };

  if (name && name.trim()) {
    update.name = name.trim();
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

  // BetterAuth stores logged-in accounts in the "user" collection.
  const result = await authUsers.updateOne(
    { email: email },
    { $set: update }
  );

  // Also keep the "users" collection in sync if a record exists there.
  await users.updateOne({ email: email }, { $set: update });

  res.send({
    acknowledged: result.acknowledged,
    modifiedCount: result.modifiedCount,
  });
});

app.listen(PORT, () => {
  console.log(` Hater Kache server is running on port: ${PORT}`);
});
