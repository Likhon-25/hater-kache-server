import express from 'express';
import 'dotenv/config'
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 5000

// middleware
app.use(express.json())
app.use(cors());

// MongoDB connection
import { MongoClient } from 'mongodb';

const client = new MongoClient(`mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-yxqvwfs-shard-00-00.wwsee86.mongodb.net:27017,ac-yxqvwfs-shard-00-01.wwsee86.mongodb.net:27017,ac-yxqvwfs-shard-00-02.wwsee86.mongodb.net:27017/?ssl=true&replicaSet=atlas-11iv20-shard-0&authSource=admin`);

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
const db = connectClient.db('haterKache');
const users = db.collection('users');
const services = db.collection('services');


app.get('/', (req, res) => {
  res.send('Hater Kache Server is running');
});

app.get('/users', async(req, res) =>{
    const cursor = users.find({})
    const result = await cursor.toArray();
    res.send(result)
})


// Serices Related API
app.post('/services', async(req, res) =>{
    const service = req.body;
    const result = await services.insertOne(service);
    res.send(result)
})
app.listen(PORT, () => {
  console.log(` Hater Kache server is running on port: ${PORT}`);
});