SELECT 'RevenueDeskAnalyticsCallFacts' AS "Dataset",
       COUNT(*) AS "RowsSeen",
       COUNT(DISTINCT "RECORD_KEY") AS "UniqueKeys",
       COUNT(CASE WHEN "RECORD_KEY" IS NULL
                        OR "CLIENT_KEY" IS NULL
                        OR "DEPLOYMENT_KEY" IS NULL
                        OR "ENVIRONMENT" IS NULL
                        OR LOWER("ENVIRONMENT") <> 'development'
                  THEN 1 ELSE NULL END) AS "BindingExceptions"
FROM "RevenueDeskAnalyticsCallFacts"
UNION ALL
SELECT 'RevenueDeskAnalyticsConversionStatusFacts' AS "Dataset",
       COUNT(*) AS "RowsSeen",
       COUNT(DISTINCT "RECORD_KEY") AS "UniqueKeys",
       COUNT(CASE WHEN "RECORD_KEY" IS NULL
                        OR "CLIENT_KEY" IS NULL
                        OR "DEPLOYMENT_KEY" IS NULL
                        OR "ENVIRONMENT" IS NULL
                        OR LOWER("ENVIRONMENT") <> 'development'
                  THEN 1 ELSE NULL END) AS "BindingExceptions"
FROM "RevenueDeskAnalyticsConversionStatusFacts"
UNION ALL
SELECT 'RevenueDeskAnalyticsDailyMetricFacts' AS "Dataset",
       COUNT(*) AS "RowsSeen",
       COUNT(DISTINCT "RECORD_KEY") AS "UniqueKeys",
       COUNT(CASE WHEN "RECORD_KEY" IS NULL
                        OR "CLIENT_KEY" IS NULL
                        OR "DEPLOYMENT_KEY" IS NULL
                        OR "ENVIRONMENT" IS NULL
                        OR LOWER("ENVIRONMENT") <> 'development'
                  THEN 1 ELSE NULL END) AS "BindingExceptions"
FROM "RevenueDeskAnalyticsDailyMetricFacts"
UNION ALL
SELECT 'RevenueDeskAnalyticsDeploymentFacts' AS "Dataset",
       COUNT(*) AS "RowsSeen",
       COUNT(DISTINCT "RECORD_KEY") AS "UniqueKeys",
       COUNT(CASE WHEN "RECORD_KEY" IS NULL
                        OR "CLIENT_KEY" IS NULL
                        OR "DEPLOYMENT_KEY" IS NULL
                        OR "ENVIRONMENT" IS NULL
                        OR LOWER("ENVIRONMENT") <> 'development'
                  THEN 1 ELSE NULL END) AS "BindingExceptions"
FROM "RevenueDeskAnalyticsDeploymentFacts"
UNION ALL
SELECT 'RevenueDeskAnalyticsFinalTestResultFacts' AS "Dataset",
       COUNT(*) AS "RowsSeen",
       COUNT(DISTINCT "RECORD_KEY") AS "UniqueKeys",
       COUNT(CASE WHEN "RECORD_KEY" IS NULL
                        OR "CLIENT_KEY" IS NULL
                        OR "DEPLOYMENT_KEY" IS NULL
                        OR "ENVIRONMENT" IS NULL
                        OR LOWER("ENVIRONMENT") <> 'development'
                  THEN 1 ELSE NULL END) AS "BindingExceptions"
FROM "RevenueDeskAnalyticsFinalTestResultFacts"
