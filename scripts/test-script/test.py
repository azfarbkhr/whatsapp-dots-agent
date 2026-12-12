import sys
import logging

logging.basicConfig(
    filename="E:/PersonalProjects/whatsapp-dots-agent/scripts/test-script/script.log",
    level=logging.INFO,
    format="%(asctime)s - %(levelname)s - %(message)s",
    filemode="a"
)

if len(sys.argv) < 2:
    logging.error("No file path provided")
    sys.exit(1)

file_path = sys.argv[1]

logging.info(f"File path: {file_path}")

try:
    with open(file_path, "r", encoding="utf-8") as file:
        content = file.read()
        logging.info(f"File content:\n{content}")

except Exception as e:
    logging.error(f"Error reading file: {e}")
    sys.exit(1)