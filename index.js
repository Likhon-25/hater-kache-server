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
const users = db.collection("users");
const services = db.collection("services");

app.get("/", (req, res) => {
  res.send("Hater Kache Server is running");
});

app.get("/users", async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
});

// Services Related API

app.get("/services", async (req, res) => {
  const query = {};

  if (req.query) {
    if (req.query.servicesType) {
      query.servicesType = req.query.servicesType;
    }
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

  const result = await services.find(query).sort({ createdAt: -1 }).toArray();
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

app.listen(PORT, () => {
  console.log(` Hater Kache server is running on port: ${PORT}`);
});
