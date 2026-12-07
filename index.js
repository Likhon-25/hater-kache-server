import express from 'express';
import 'dotenv/config'
import cors from 'cors';
const app = express();
const PORT = process.env.PORT || 5000

// middleware
app.use(express.json())
app.use(cors());

app.get('/', (req, res) => {
  res.send('Hater Kache Server is running');
});

app.listen(PORT, () => {
  console.log(` Hater Kache server is running on port: ${PORT}`);
});