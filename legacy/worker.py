import time
from app import init, dispatch_one
init()
while True:
    dispatch_one()
    time.sleep(2)
