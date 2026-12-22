#!/bin/bash

# The bucket the test runner uploads its results to, as the CDP Portal's S3 path does.
aws s3 mb s3://test-results

# Where the CDP uploader puts packaging files, for upload-timing.
aws s3 mb s3://waste-submit-packaging-files

# What the CDP uploader itself needs: where a file waits to be scanned, the scanner's results, its callbacks, its
# upload sessions, and the mock scanner's queue, which is told of each file that arrives in quarantine.
aws s3 mb s3://cdp-uploader-quarantine
aws sqs create-queue --queue-name cdp-clamav-results
aws sqs create-queue --queue-name cdp-uploader-scan-results-callback.fifo --attributes '{"FifoQueue":"true","ContentBasedDeduplication":"true"}'
aws sqs create-queue --queue-name cdp-uploader-download-requests
aws dynamodb create-table --table-name cdp-uploader-session --attribute-definitions AttributeName=id,AttributeType=S --key-schema AttributeName=id,KeyType=HASH --billing-mode PAY_PER_REQUEST
aws sqs create-queue --queue-name mock-clamav
aws s3api put-bucket-notification-configuration --bucket cdp-uploader-quarantine --notification-configuration '{"QueueConfigurations":[{"QueueArn":"arn:aws:sqs:eu-west-2:000000000000:mock-clamav","Events":["s3:ObjectCreated:*"]}]}'
