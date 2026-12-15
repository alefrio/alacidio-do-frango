import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { X509Certificate } from "node:crypto";
import {
  createDatabasePoolOptions,
  databaseCaDiagnosticFields,
  normalizeDatabaseCaPem,
} from "../netlify/functions/_shared/database.mjs";

const filePath = process.argv[2] || join(homedir(), "Downloads", "prod-ca-2021.crt");

let original;
try {
  original = await readFile(filePath, "utf8");
} catch {
  console.error("Could not read the CA file. Pass its path as the first argument.");
  process.exitCode = 1;
}

if (original !== undefined) {
  const normalized = normalizeDatabaseCaPem(original);
  const blocks = normalized.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const certificates = blocks.map((block) => {
    try {
      const certificate = new X509Certificate(block);
      const validFrom = Date.parse(certificate.validFrom);
      const validTo = Date.parse(certificate.validTo);
      const now = Date.now();
      return {
        interpretable: true,
        ca: certificate.ca,
        subject: certificate.subject,
        issuer: certificate.issuer,
        validFrom: certificate.validFrom,
        validTo: certificate.validTo,
        withinValidity: Number.isFinite(validFrom) && Number.isFinite(validTo)
          && validFrom <= now && now <= validTo,
      };
    } catch {
      return {
        interpretable: false,
        ca: null,
        subject: null,
        issuer: null,
        validFrom: null,
        validTo: null,
        withinValidity: false,
      };
    }
  });

  const validatePoolOptions = (caEnv) => {
    try {
      const options = createDatabasePoolOptions({
        DATABASE_URL: "postgresql://diagnostic.invalid:5432/postgres",
        ...caEnv,
      });
      return {
        accepted: true,
        rejectUnauthorized: options.ssl.rejectUnauthorized,
        hostnameVerifierConfigured: typeof options.ssl.checkServerIdentity === "function",
      };
    } catch (error) {
      return {
        accepted: false,
        failureCode: typeof error?.code === "string" ? error.code : "UNKNOWN",
      };
    }
  };
  const encoded = Buffer.from(original, "utf8").toString("base64");
  const poolValidation = {
    legacyPem: validatePoolOptions({ DATABASE_SSL_CA: original }),
    base64: validatePoolOptions({ DATABASE_SSL_CA_BASE64: encoded }),
    base64Priority: validatePoolOptions({
      DATABASE_SSL_CA_BASE64: encoded,
      DATABASE_SSL_CA: "ignored legacy fallback",
    }),
  };

  console.log(JSON.stringify({
    fileName: basename(filePath),
    original: databaseCaDiagnosticFields(original, blocks.length, "input"),
    normalized: {
      ...databaseCaDiagnosticFields(normalized, blocks.length, "normalized"),
      changed: normalized !== original,
      matchesTrimmedOriginal: normalized === original.trim(),
    },
    certificates,
    poolValidation,
  }, null, 2));
}
