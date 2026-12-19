"""Training script for the Cotton Leaf Check model (YOLOv8n, 6 classes).

Settings used for the model in best.pt: epochs=10, batch=16, imgsz=640, all other
Ultralytics defaults (optimizer 'auto' resolves to AdamW for a run this short).
Dataset: Roboflow "cotton-disease-detection" (CC BY 4.0), 1,856 images, see data.yaml.
Download the dataset in YOLOv8 format, put it next to this file, fix the paths in data.yaml if needed.
"""
from ultralytics import YOLO

if __name__ == "__main__":
    model = YOLO("yolov8n.pt")
    model.train(data="data.yaml", epochs=10, batch=16, imgsz=640)
