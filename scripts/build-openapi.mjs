import { writeFile } from 'node:fs/promises';
import swaggerJsdoc from 'swagger-jsdoc';
import { swaggerOptions } from '../dist/config/swagger.config.js';

const spec = swaggerJsdoc(swaggerOptions);
await writeFile(new URL('../dist/openapi.json', import.meta.url), JSON.stringify(spec));
