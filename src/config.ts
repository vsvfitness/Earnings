import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

export const config = {
  fiscalApiKey: process.env.FISCAL_API_KEY || null,
  headless:
    process.env.HEADLESS !== undefined
      ? process.env.HEADLESS.toLowerCase() === 'true'
      : true,
  concurrency:
    process.env.CONCURRENCY !== undefined
      ? parseInt(process.env.CONCURRENCY, 10)
      : (process.env.HEADLESS !== undefined && process.env.HEADLESS.toLowerCase() === 'false' ? 1 : 3),
  timeout: parseInt(process.env.TIMEOUT || '60000', 10),

  gdrive: {
    clientId: process.env.GDRIVE_CLIENT_ID || '',
    clientSecret: process.env.GDRIVE_CLIENT_SECRET || '',
    refreshToken: process.env.GDRIVE_REFRESH_TOKEN || '',
    folderId: process.env.GDRIVE_FOLDER_ID || '',
    folderName: process.env.GDRIVE_FOLDER_NAME || 'Earnings',
    enabled: Boolean(
      process.env.GDRIVE_CLIENT_ID &&
      process.env.GDRIVE_CLIENT_SECRET &&
      process.env.GDRIVE_REFRESH_TOKEN
    )
  },

  secUserAgent:
    process.env.SEC_USER_AGENT || 'EarningsResearchBot/1.0 (contact@earnings-research.org)',

  paths: {
    data: process.env.DATA_DIR
      ? path.resolve(process.env.DATA_DIR)
      : path.resolve(process.cwd(), 'data'),
    db: path.resolve(process.cwd(), 'state', 'db.sqlite'),
    tickersConfig: path.resolve(process.cwd(), 'tickers.json'),
    outputAudio: path.resolve(process.cwd(), 'output', 'audio'),
    debug: path.resolve(process.cwd(), 'debug'),
    browserProfile: path.resolve(process.cwd(), 'browser_profile')
  }
};
